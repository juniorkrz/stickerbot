import { Boom } from '@hapi/boom'
import makeWASocket, {
  delay,
  DisconnectReason,
  extractMessageContent,
  fetchLatestBaileysVersion,
  isJidGroup,
  useMultiFileAuthState,
  WACallEvent,
  WACallUpdateType
} from '@whiskeysockets/baileys'
import crypto from 'crypto'
import express from 'express'
import fs from 'fs'
import moment from 'moment'
import Pino from 'pino'
import { imageSync } from 'qr-image'
import qrcode from 'qrcode-terminal'

import { baileys, bot } from './config'
import { loadAdsConfig } from './handlers/ads'
import { handleSenderParticipation } from './handlers/community'
import {
  addVip,
  getAllBannedUsers,
  getSetting,
  getVips,
  initializeDB,
  isUserBanned,
  senderIsVip,
  setSetting
} from './handlers/db'
import { initializeEmojiMix } from './handlers/emojiMix'
import { getLogger } from './handlers/logger'
import { handleLimitedSender } from './handlers/senderUsage'
import {
  makeSticker
} from './handlers/sticker'
import { getTotalCommandsLoaded, handleText } from './handlers/text'
import { handleEyesReply } from './handlers/viewOnce'
import { initVipPayments, processPayment } from './handlers/vipPayments'
import {
  attachMessageStore,
  clearConnectionAuth,
  loadPanelSettings,
  mountPanel,
  setConnectionEnabled,
  setConnectionState,
  setPairingCode
} from './panel'
import { WAMessageExtended } from './types/Message'
import { drawHeader } from './utils/art'
import { scheduleAutoRestart } from './utils/autoRestart'
import {
  amAdminOfGroup,
  checkBotAdminStatus,
  deleteMessage,
  extractCaptionsFromBodyOrCaption,
  getBody,
  getCaption,
  getDocumentMessageFromContent,
  getFullCachedGroupMetadata,
  getImageMessageFromContent,
  getPhoneFromJid,
  getQuotedMessage,
  getStickerMessageFromContent,
  getVideoMessageFromContent,
  groupFetchAllParticipatingJids,
  isJidAdminOfGroup,
  isMentioned,
  logAction,
  sendLogToAdmins,
  setupBot,
} from './utils/baileysHelper'
import { colors } from './utils/colors'
import {
  checkForUpdates,
  createDirectoryIfNotExists,
  deleteStoreIfFileIsTooLarge,
  getExtensionFromMimetype,
  getProjectHomepage,
  getProjectLocalVersion
} from './utils/misc'
import { makeInMemoryStore } from './utils/store'

// get the logger
const logger = getLogger()

// create express webserver
const app = express()
app.use(express.json({ limit: '80mb' })) // for parsing application/json (the panel uploads media as base64)
app.use(express.urlencoded({ extended: true,
  limit: '1mb' })) // for parsing application/x-www-form-urlencoded

// Requests coming through Cloudflare (public tunnel) may only reach the panel and the Mercado Pago webhook.
// /qr, /code and /api/* would let anyone pair a device with the bot or list its groups.
app.use((req, res, next) => {
  const viaCloudflare = !!req.headers['cf-ray'] || !!req.headers['cf-connecting-ip']
  if (!viaCloudflare) return next()
  if (req.path === '/painel' || req.path.startsWith('/painel/') || req.path === '/api/mercadopago-webhook') return next()
  res.status(404).send('Not found')
})

// directories to be created
const directories = {
  creds: `/data/${bot.sessionId}/creds`,
  store: `/data/${bot.sessionId}/store`,
  resources: `/data/${bot.sessionId}/resources`
}

// create directories
Object.values(directories).forEach(async dir => {
  await createDirectoryIfNotExists(dir)
})

// to do something before starting
let inWarmup = true

let client: ReturnType<typeof makeWASocket>
let cmmAnnGroupJid: string | undefined
let qr: string | undefined
let pairingCode: string | undefined

// store filepath
const storeFilepath = `${directories.store}/baileys.json`
// delete store file if it's too large
if (baileys.storeAutoDelete) deleteStoreIfFileIsTooLarge(storeFilepath)
// the store maintains the data of the WA connection in memory
const store = makeInMemoryStore()
// read from a file
store.readFromFile(storeFilepath)
// saves the state to a file every 10s
setInterval(() => {
  store.writeToFile(storeFilepath)
}, 10_000)

// to skip unread messages by environment variable or args
const skipUnreadMessages = baileys.skipUnreadMessages || process.argv.includes('--skip-unread')

// is the bot running in development?
export const dev = process.argv.includes('--dev')

// the moment the bot started
export const startedAt: moment.Moment = moment()

// exportable client
export const getClient = (): ReturnType<typeof makeWASocket> => {
  return client
}

// exportable community announcement group jid setter
export const setCommunityAnnounceGroupJid = (jid: string): void => {
  cmmAnnGroupJid = jid
}

// exportable community announcement group jid
export const getCommunityAnnounceGroupJid = (): string | undefined => {
  return cmmAnnGroupJid
}

// exportable store
export const getStore = (): ReturnType<typeof makeInMemoryStore> => {
  return store
}

// exportable botStartedAt
export const botStartedAt = (): moment.Moment => {
  return startedAt
}

// phone that receives a pairing code instead of a QR code (SB_PHONE_NUMBER with SB_USE_QR_CODE=false, or the panel)
let pairingPhone: string | undefined = !baileys.useQrCode && baileys.phoneNumber
  ? baileys.phoneNumber.replaceAll(/[^0-9]/g, '')
  : undefined
// bumped on every session reset; events from older sockets are ignored
let socketGeneration = 0
// WhatsApp session switched on in the panel (Settings key wa.enabled); off = no connection, no QR code loop
let waEnabled = true
const WA_ENABLED_KEY = 'wa.enabled'

export const isWhatsAppEnabled = () => waEnabled

// nobody scanned the QR code / pairing code for this long: switch the session off (turn it back on in the panel)
const QR_TIMEOUT_MS = 5 * 60 * 1000
let qrWaitingSince: number | undefined

const persistWhatsAppEnabled = async (enabled: boolean) => {
  waEnabled = enabled
  setConnectionEnabled(enabled)
  await setSetting(WA_ENABLED_KEY, enabled ? '1' : '0')
}

// panel: switches the WhatsApp session off (keeps the saved credentials) or back on
export const setWhatsAppEnabled = async (enabled: boolean) => {
  if (enabled === waEnabled) return
  qrWaitingSince = undefined
  await persistWhatsAppEnabled(enabled)
  socketGeneration++
  if (enabled) {
    logger.info(`${colors.green}[WA]${colors.reset} Session enabled in the panel, connecting...`)
    await connectToWhatsApp()
    return
  }
  // ends the socket without logging out, so the session can be resumed later
  client?.end(undefined)
  qr = undefined
  pairingCode = undefined
  setConnectionState('close')
  clearConnectionAuth('Sessão do WhatsApp desativada no painel.')
  logger.warn(`${colors.green}[WA]${colors.yellow} Session disabled in the panel (credentials kept)`)
}

// moves the credentials away so the next connection starts a new session (QR code / pairing code)
const discardCredentials = async () => {
  const backup = `${directories.creds}.old`
  await fs.promises.rm(backup, { recursive: true,
    force: true })
  await fs.promises.rename(directories.creds, backup).catch(() => undefined)
  await createDirectoryIfNotExists(directories.creds)
  qr = undefined
  pairingCode = undefined
}

// panel: disconnects the current device, discards the session and starts a new one
export const resetWhatsAppSession = async (mode: 'qr' | 'code', phone?: string) => {
  // renewing means the owner wants the bot connected again
  qrWaitingSince = undefined
  if (!waEnabled) await persistWhatsAppEnabled(true)
  pairingPhone = mode === 'code' ? phone : undefined
  socketGeneration++
  const old = client
  if (old) {
    if (old.user) await old.logout().catch(() => undefined)
    else old.end(undefined)
  }
  await discardCredentials()
  clearConnectionAuth()
  const how = mode === 'code' ? `pairing code for ${phone}` : 'QR code'
  logger.warn(`${colors.green}[WA]${colors.yellow} Session reset (${how})`)
  await connectToWhatsApp()
}

const connectToWhatsApp = async () => {
  if (!waEnabled) return
  const generation = socketGeneration
  const isCurrent = () => generation === socketGeneration
  const { state, saveCreds } = await useMultiFileAuthState(directories.creds)
  const { version } = await fetchLatestBaileysVersion()
  if (!isCurrent()) return

  const sock = makeWASocket({
    version,
    auth: state,
    /* eslint-disable-next-line  @typescript-eslint/no-explicit-any */
    logger: Pino({ level: 'silent' }) as any
  })
  client = sock
  let pairingRequested = false
  let loggedOut = false

  // will listen from this client
  store.bind(sock.ev)
  // conversation history for the admin panel
  attachMessageStore(sock.ev)
  setConnectionState('connecting')

  sock.ev.on('creds.update', async () => {
    // a logged out / replaced session must not recreate the discarded files
    if (isCurrent() && !loggedOut) await saveCreds()
  })

  sock.ev.on('connection.update', async (update) => {
    if (!isCurrent() || !update.qr) return
    qrWaitingSince ??= Date.now()
    if (Date.now() - qrWaitingSince > QR_TIMEOUT_MS) {
      const minutes = Math.round(QR_TIMEOUT_MS / 60_000)
      logger.warn(`${colors.green}[WA]${colors.yellow} Nobody scanned the QR code for ${minutes} min, disabling the session`)
      await setWhatsAppEnabled(false)
      clearConnectionAuth(`Ninguém leu o QR Code em ${minutes} minutos e a sessão foi desativada. ` +
        'Clique em "Ativar sessão" quando for conectar.')
      return
    }
    qr = update.qr
    if (pairingPhone && !sock.authState.creds.registered) {
      if (pairingRequested) return
      pairingRequested = true
      try {
        pairingCode = await sock.requestPairingCode(pairingPhone)
        logger.info(`${colors.green}[WA]${colors.reset} Pairing code for ${pairingPhone}: ${pairingCode}`)
        setPairingCode(pairingCode)
      } catch (error) {
        pairingRequested = false
        logger.error(`${colors.green}[WA]${colors.reset} Error requesting pairing code: ${error}`)
      }
      return
    }
    setConnectionState('connecting', qr)
    if (baileys.useQrCode) qrcode.generate(qr, { small: true })
  })

  sock.ev.on('connection.update', async (update) => {
    if (!isCurrent()) return
    const { connection, lastDisconnect } = update
    if (connection === 'close') {
      const error = lastDisconnect?.error as Boom | undefined
      const statusCode = error?.output?.statusCode
      const reason = `${statusCode ?? '?'}: ${error?.message ?? 'unknown'}`
      logger.warn(`${colors.green}[WA]${colors.yellow} Lost connection (${reason})`)
      if (statusCode === DisconnectReason.loggedOut) {
        // the phone removed this device: the credentials are dead, start over so a new QR / code shows up
        loggedOut = true
        logger.warn(`${colors.green}[WA]${colors.yellow} Logged out by WhatsApp, discarding the session`)
        await discardCredentials()
        clearConnectionAuth('O WhatsApp desconectou o aparelho. Conecte de novo pelo QR Code ou pelo código.')
      }
      setConnectionState('close')
      if (!isCurrent()) return
      logger.info(`${colors.green}[WA]${colors.reset} Reconnecting...`)
      await delay(statusCode === DisconnectReason.restartRequired ? 0 : 3000)
      if (isCurrent()) connectToWhatsApp()
    } else if (connection === 'open') {
      qrWaitingSince = undefined
      setConnectionState('open')
      logger.info(`${colors.green}[WA]${colors.reset} Opened connection`)
      if (!dev) await setupBot()
      logger.info(`${bot.name} is ${colors.green}ready${colors.reset}!`)
      if (dev) logger.warn('Development mode is active!')
      if (!dev) sendLogToAdmins(`*[STATUS]*: ${bot.name} está online!`)
      if (!dev) checkBotAdminStatus()
    }
  })

  /* sock.ev.on('group-participants.update', async (event) => {}) */

  // Refuse calls
  sock.ev.on('call', async (call: WACallEvent[]) => {
    if (bot.refuseCalls) {
      const callFrom: string = call[0].chatId
      const callStatus: WACallUpdateType = call[0].status
      if (callStatus === 'offer') {
        logger.info(`Refusing call from ${colors.green}${callFrom}${colors.reset}`)
        await client.rejectCall(call[0].id, call[0].from).catch(error => {
          logger.error(`Error refusing call: ${error}`)
        })
      }
    }
  })

  // Receive and process messages
  sock.ev.on('messages.upsert', async (event) => {
    // Skip messages received while offline, if specified
    if (
      inWarmup &&
      skipUnreadMessages &&
      event.type == 'append'
    ) {
      const totalSkippedMessages = event.messages.length
      if (totalSkippedMessages > 0) {
        logger.warn(`Skipped ${totalSkippedMessages} message${totalSkippedMessages > 1 ? 's' : ''} ` +
          'received while offline')
      }
      inWarmup = false
      return
    }

    for (const message of event.messages as WAMessageExtended[]) {
      // This is where the fun begins!

      // Do nothing if self, if no message, no remoteJid, Broadcast, Reaction
      if (
        message.key.fromMe ||
        !message.message ||
        !message.key.remoteJid ||
        message.key.remoteJid === 'status@broadcast'
      )
        continue

      // Get the jid of the chat
      const jid = message.key.remoteJid
      // Get the sender of the message
      const sender = message.key.participant
        ? message.key.participant
        : jid
      // Is this a Group?
      const isGroup = isJidGroup(jid)
      // If so, get the group
      const group = isGroup
        ? await getFullCachedGroupMetadata(jid)
        : undefined
      // Get the sender phone
      const phone = await getPhoneFromJid(sender)

      // Muted groups (set in the panel): the bot ignores everything from them
      if (isGroup && bot.mutedGroups.includes(jid)) continue

      // Response only to bot master
      if (dev && (bot.admins.length > 0 && phone !== bot.admins[0])) {
        logger.info(`[MASTER ONLY]: Skipping message from ${phone}`)
        continue
      }

      // Is the sender an bot admin?
      const isBotAdmin = phone ? bot.admins.includes(phone) : false
      // Is the sender an admin of the group?
      const isGroupAdmin = await isJidAdminOfGroup(sender, group)
      // Is the Bot an admin of the group?
      const amAdmin = await amAdminOfGroup(group)
      // Is sender banned?
      // (bans may be stored as @lid, as <phone>@s.whatsapp.net or just the phone)
      const isBanned = await isUserBanned(
        phone ? [sender, phone, `${phone}@s.whatsapp.net`] : [sender]
      )
      // Is sender VIP?
      const isVip = await senderIsVip(sender, phone)

      // Message local timestamp
      message.messageLocalTimestamp = Date.now()

      // Skips personal chats unless specified
      if (!isGroup) {
        if (bot.groupsOnly) {
          continue
        }
      } else {
        // Skips non-administered groups unless specified
        if (bot.groupAdminOnly && !amAdmin) {
          continue
        }
      }

      // Delete messages of banned users, except Owner
      if (!isBotAdmin && isBanned) {
        await deleteMessage(message)
        continue
      }

      // Reactions are not processed
      if (message.message.reactionMessage) continue

      // Hidden command: reply 👀 to a view once message to receive it privately
      if (await handleEyesReply(message, jid, group, sender, isBotAdmin, isVip)) continue

      // Handle simple text message
      // Body of message is different whether it's individual or group
      const text = getBody(message) || getCaption(message)
      if (text) {
        try {
          const result = await handleText(message, sender, text, group, isBotAdmin, isVip, isGroupAdmin, amAdmin)
          if (result) continue
        } catch (error) {
          if (error) {
            logger.error(`An error occurred while processing the message: ${error}`)
          } else {
            logger.error('An error occurred while processing the message: An unexpected error occurred')
          }
          continue
        }
      }

      // Was the bot mentioned?
      const botMentioned = isGroup ? await isMentioned(message, client.user?.id) : false

      if (isGroup) {
        // Is it an official bot group?
        const isBotGroup = bot.groups.includes(jid)
        // If the bot was not mentioned and it's not an official group, skip.
        if (!(botMentioned || isBotGroup)) continue
      }

      // get quoted message
      const quotedMsg = getQuotedMessage(message)

      // get target message
      const targetMessage = botMentioned && quotedMsg
        ? quotedMsg
        : message

      // Extract message content
      const content = extractMessageContent(targetMessage.message)
      if (!content) continue

      // Handle audio message
      /* if (getAudioMessageFromContent(content)) {
                await handleAudio(message)
                continue
            } */

      // Handle Image / GIF / Video message

      if (
        getImageMessageFromContent(content) ||
        getVideoMessageFromContent(content)
      ) {
        // If sender is rate limited, do nothing
        const isSenderRateLimited = await handleLimitedSender(message, jid, group, sender)
        if (isSenderRateLimited) return

        // If the sender is not a member of the community, do nothing (only if SB_FORCE_COMMUNITY is true)
        const isCmmMember = isVip || await handleSenderParticipation(message, jid, group, sender)
        if (!isCmmMember) return

        const isAnimated = content.videoMessage?.seconds ? true : false
        const commandName = isAnimated ? 'Animated Sticker' : 'Static Sticker'
        logAction(message, jid, group, commandName)

        const source = quotedMsg ? getBody(message) : getCaption(message)
        const captions = source ? await extractCaptionsFromBodyOrCaption(source) : undefined

        await makeSticker(message, {
          captions,
          quotedMsg: quotedMsg,
          animated: isAnimated
        })
        continue
      }

      // Handle document message

      const documentMessage = getDocumentMessageFromContent(content)
      if (
        documentMessage
      ) {
        // If sender is rate limited, do nothing
        const isSenderRateLimited = await handleLimitedSender(message, jid, group, sender)
        if (isSenderRateLimited) return

        // If the sender is not a member of the community, do nothing (only if SB_FORCE_COMMUNITY is true)
        const isCmmMember = isVip || await handleSenderParticipation(message, jid, group, sender)
        if (!isCmmMember) return

        // get mimetype
        const mimetype = documentMessage.mimetype
        // get the file extension
        // some apps send files as application/octet-stream: fall back to the file name extension
        const nameExtension = documentMessage.fileName?.split('.').pop()?.toLowerCase()
        const fileExtension = getExtensionFromMimetype(mimetype!) ||
          (nameExtension && ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov', 'webm'].includes(nameExtension)
            ? nameExtension
            : undefined)

        if (fileExtension) {
          const commandName = 'Doc as Sticker'
          logAction(message, jid, group, commandName)

          const source = quotedMsg ? getBody(message) : getCaption(message)
          const captions = source ? await extractCaptionsFromBodyOrCaption(source) : undefined

          await makeSticker(message, {
            captions,
            quotedMsg: quotedMsg
          })
        }
        continue
      }

      // Handle sticker message
      if (getStickerMessageFromContent(content)) {
        // If sender is rate limited, do nothing
        const isSenderRateLimited = await handleLimitedSender(message, jid, group, sender)
        if (isSenderRateLimited) return

        // If the sender is not a member of the community, do nothing (only if SB_FORCE_COMMUNITY is true)
        const isCmmMember = isVip || await handleSenderParticipation(message, jid, group, sender)
        if (!isCmmMember) return

        const source = quotedMsg ? getBody(message) : getCaption(message)
        const captions = source ? await extractCaptionsFromBodyOrCaption(source) : undefined
        if (source && captions && captions.length > 0) {
          // Send sticker with caption
          const isAnimated = content.stickerMessage?.isAnimated || content.videoMessage?.seconds
            ? true
            : false

          logAction(message, jid, group, 'Sticker with Caption')

          await makeSticker(message, {
            captions,
            quotedMsg: quotedMsg,
            animated: isAnimated
          })
        }
        continue
      }
    }
  })
}

app.get('/', (_req, res) => {
  res.json({
    status: 'ok',
    session: bot.sessionId,
    git: getProjectHomepage(),
    version: getProjectLocalVersion()
  })
})

app.get('/qr', (_req, res) => {
  if (qr) res.end(imageSync(qr))
  else res.end(client.authState.creds.me?.id)
})

app.get('/code', (_req, res) => {
  res.json({
    status: 'ok',
    pairingCode: pairingCode ? pairingCode : false
  })
})

app.get('/api/groups', async (req, res) => {
  res.json({
    status: 'ok',
    data: await groupFetchAllParticipatingJids()
  })
})

app.post('/api/webhook', (req, res) => {
  logger.info(req.body)
  res.json({
    status: 'ok',
    data: req.body
  })
})

app.post('/api/mercadopago-webhook', async (req, res) => {
  // Responde rápido (o MP exige 2xx) e processa em seguida
  res.status(200).send('ok')
  try {
    // Webhooks novos mandam o id na query (data.id) e no corpo ({ type, data: { id } }); IPN antigo usa ?topic=&id=
    const topic = String(req.query.type || req.query.topic || req.body?.type || req.body?.topic || '')
    const id = String(req.query['data.id'] || req.body?.data?.id || req.query.id || '')
    if (!topic.startsWith('payment') || !id) return

    // Assinatura: se veio e está errada, descarta. Se não veio (IPN), segue: o pagamento é sempre
    // conferido direto na API do Mercado Pago, então um aviso falso não consegue liberar VIP.
    const xSignature = req.headers['x-signature'] as string | undefined
    // O IPN antigo (?id=&topic=payment) chega junto com o webhook novo, mas a assinatura dele não segue o
    // template oficial (só vale para ?data.id=&type=): não dá para validar, então só o webhook novo é conferido.
    const legacyIpn = !!req.query.topic && !req.query['data.id']
    if (bot.mpWebhookSecret && xSignature && !legacyIpn) {
      let ts = ''
      let v1 = ''
      for (const part of xSignature.split(',')) {
        const [key, value] = part.split('=').map(v => v.trim())
        if (key === 'ts') ts = value
        if (key === 'v1') v1 = value
      }
      // Template oficial: id:[data.id da URL];request-id:[x-request-id];ts:[ts];
      // Cada parte só entra se existir (o aviso no formato antigo, ?id=&topic=, não tem data.id na URL)
      const dataIdQuery = req.query['data.id'] ? String(req.query['data.id']) : ''
      const requestId = req.headers['x-request-id'] ? String(req.headers['x-request-id']) : ''
      const manifest = (dataIdQuery ? `id:${/^[a-z0-9]+$/i.test(dataIdQuery) ? dataIdQuery.toLowerCase() : dataIdQuery};` : '') +
        (requestId ? `request-id:${requestId};` : '') +
        `ts:${ts};`
      const digest = crypto.createHmac('sha256', bot.mpWebhookSecret).update(manifest).digest('hex')
      const valid = v1.length === digest.length && crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(v1))
      if (!valid) {
        logger.error(`[VIP] Assinatura inválida no webhook do MP (pagamento ${id}) — ` +
          `query: ${Object.keys(req.query).join(',') || '-'}, data.id na URL: ${dataIdQuery ? 'sim' : 'não'}, ` +
          `x-request-id: ${requestId ? 'sim' : 'não'}, ts: ${ts || '-'}`)
        return
      }
    }

    const result = await processPayment(id)
    logger.info(`[VIP] Webhook do MP: pagamento ${id} -> ${result}`)
  } catch (error) {
    logger.error(`Error processing MP Webhook: ${error}`)
  }
})

const stickerBot = async () => {
  drawHeader()

  await checkForUpdates()

  await initializeDB()
  await initVipPayments()
  await loadPanelSettings()
  await loadAdsConfig()
  await initializeEmojiMix()

  if ((await getSetting(WA_ENABLED_KEY)) === '0') {
    waEnabled = false
    setConnectionEnabled(false)
    setConnectionState('close')
    clearConnectionAuth('Sessão do WhatsApp desativada no painel.')
    logger.warn(`${colors.green}[WA]${colors.yellow} Session is disabled in the panel, not connecting`)
  } else {
    connectToWhatsApp()
  }

  scheduleAutoRestart()

  const totalCommandsLoaded = getTotalCommandsLoaded()
  if (totalCommandsLoaded == 0) {
    logger.warn(`${colors.purpleLight}[COMMANDS]${colors.reset} No commands loaded`)
  } else {
    logger.info(`${colors.purpleLight}[COMMANDS]${colors.reset} ` +
      `${totalCommandsLoaded} command${totalCommandsLoaded > 1 ? 's' : ''} have been loaded!`)
  }

  const totalAdmins = bot.admins.length
  if (totalAdmins == 0) {
    logger.warn(`${colors.yellow}[ADMINS]${colors.reset} No admins were loaded!`)
  } else {
    logger.info(`${colors.yellow}[ADMINS]${colors.reset} ${totalAdmins} admin${totalAdmins > 1 ? 's' : ''} loaded!`)
  }

  if (bot.vipSystem) {
    const vips = await getVips()
    const totalVips = vips.length
    logger.info(`${colors.yellow}[VIPS]${colors.reset} ${colors.green}Enabled${colors.reset} - ${totalVips} VIPs!`)
  } else {
    logger.info(`${colors.yellow}[VIPS]${colors.reset} ${colors.red}Disabled${colors.reset}!`)
  }

  const totalGroups = bot.groups.length
  if (totalGroups == 0) {
    logger.warn(`${colors.blue}[GROUPS]${colors.reset} No groups have been set!`)
  } else {
    logger.info(`${colors.blue}[GROUPS]${colors.reset} ${totalGroups} ` +
      `group${totalGroups > 1 ? 's' : ''} have been set!`)
  }

  const banneds = await getAllBannedUsers()
  const totalBanned = banneds.length
  if (totalBanned == 0) {
    logger.warn(`${colors.red}[BANS]${colors.reset} No users banned!`)
  } else {
    logger.info(`${colors.red}[BANS]${colors.reset} ${totalBanned} user${totalBanned > 1 ? 's' : ''} banned!`)
  }

  if (bot.refuseCalls) {
    logger.info(`${colors.green}[CALLS]${colors.reset} Refuse calls is ${colors.green}active${colors.reset}, ` +
      'the bot will reject all calls automatically!')
  } else {
    logger.info(`${colors.green}[CALLS]${colors.reset} Refuse calls ${colors.red}disabled${colors.reset}, ` +
      'the bot does not reject calls.')
  }

  mountPanel(app)

  const port = 3000
  app.listen(port, () => logger.info(`${colors.blue}[WS]${colors.reset} ` +
    `Started on port ${colors.green}${port}${colors.reset}`))
}

stickerBot()
