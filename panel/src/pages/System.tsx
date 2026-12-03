import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { KeyRound, LockKeyhole, LogOut, Monitor, Pause, Play, Power, PowerOff, QrCode, RefreshCcw, RotateCw, Smartphone, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { Badge, Button, Card, Field, Input, Loading, Modal, Page, PageHeader, SearchInput, Spinner, Tabs, useUi } from '../components/ui'
import { API_BASE, del, get, post, put } from '../lib/api'
import { useAuth } from '../lib/auth'
import { useLiveState } from '../lib/events'
import { formatDateTime, formatDuration, formatPhone, formatTime, timeAgo } from '../lib/format'
import type { LogEntry, SystemStatus } from '../lib/types'

type Level = 'all' | 'warn' | 'error'

const Logs = () => {
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [paused, setPaused] = useState(false)
  const [level, setLevel] = useState<Level>('all')
  const [search, setSearch] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  useEffect(() => {
    get<LogEntry[]>('/system/logs').then(setEntries).catch(() => undefined)
    // stream próprio com logs=1
    const source = new EventSource(`${API_BASE}/system/events?logs=1`, { withCredentials: true })
    source.addEventListener('log', e => {
      if (pausedRef.current) return
      const entry = JSON.parse((e as MessageEvent).data) as LogEntry
      setEntries(list => (list.length > 1500 ? [...list.slice(-1200), entry] : [...list, entry]))
    })
    return () => source.close()
  }, [])

  const visible = useMemo(() => entries.filter(e =>
    (level === 'all' || (level === 'warn' ? e.level !== 'info' : e.level === 'error')) &&
    (!search || e.message.toLowerCase().includes(search.toLowerCase()))), [entries, level, search])

  useEffect(() => {
    const el = boxRef.current
    if (el && !paused && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight
  }, [visible, paused])

  return (
    <Card title="Logs ao vivo" padded={false} action={
      <div className="flex gap-1">
        <Button size="sm" variant="ghost" icon={paused ? <Play className="size-4" /> : <Pause className="size-4" />} onClick={() => setPaused(p => !p)}>
          {paused ? 'Continuar' : 'Pausar'}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Limpar tela" onClick={() => setEntries([])}><Trash2 className="size-4" /></Button>
      </div>
    }>
      <div className="flex flex-col gap-2 border-b border-border p-3 sm:flex-row sm:items-center">
        <SearchInput value={search} onChange={setSearch} placeholder="Filtrar logs" className="sm:w-72" />
        <Tabs<Level> value={level} onChange={setLevel} items={[
          { value: 'all', label: 'Tudo' },
          { value: 'warn', label: 'Avisos e erros' },
          { value: 'error', label: 'Só erros' }
        ]} />
      </div>
      <div ref={boxRef} className="h-[480px] overflow-y-auto bg-[#0b141a] p-3 font-mono text-[12px] leading-5 text-[#d1d7db]">
        {visible.map(e => (
          <div key={e.id} className="whitespace-pre-wrap break-all">
            <span className="text-[#8696a0]">{formatTime(e.ts)}:{String(new Date(e.ts).getSeconds()).padStart(2, '0')} </span>
            <span className={clsx(e.level === 'error' ? 'text-[#f15c6d]' : e.level === 'warn' ? 'text-[#f0b232]' : 'text-[#53bdeb]')}>
              {e.level.toUpperCase().padEnd(5)}
            </span>{' '}
            {e.message}
          </div>
        ))}
        {visible.length === 0 && <div className="text-[#8696a0]">Nenhuma linha.</div>}
      </div>
    </Card>
  )
}

interface Session {
  id: string
  current: boolean
  ip: string | null
  userAgent: string | null
  createdAt: number
  lastSeenAt: number
  expiresAt: number
}

const deviceName = (ua: string | null) => {
  const u = ua || ''
  const os = /iphone|ipad/i.test(u) ? 'iPhone/iPad' : /android/i.test(u) ? 'Android' : /windows/i.test(u) ? 'Windows'
    : /mac os/i.test(u) ? 'Mac' : /linux/i.test(u) ? 'Linux' : 'Dispositivo'
  const browser = /edg\//i.test(u) ? 'Edge' : /chrome\//i.test(u) ? 'Chrome' : /firefox\//i.test(u) ? 'Firefox'
    : /safari\//i.test(u) ? 'Safari' : ''
  return { label: [browser, os].filter(Boolean).join(' · '), mobile: /iphone|android|mobile/i.test(u) }
}

const Sessions = () => {
  const { toast, confirm } = useUi()
  const query = useQuery({ queryKey: ['sessions'], queryFn: () => get<Session[]>('/auth/sessions') })
  const refresh = () => query.refetch()
  const others = (query.data || []).filter(s => !s.current).length
  return (
    <Card title="Sessões ativas do painel" padded={false} action={others > 0 && (
      <Button size="sm" variant="ghost" className="text-danger" icon={<LogOut className="size-4" />} onClick={async () => {
        if (await confirm({ title: 'Encerrar as outras sessões?', message: 'Todos os outros aparelhos saem do painel na hora.', confirmLabel: 'Encerrar', danger: true })) {
          await post('/auth/sessions/revoke-others').then(() => { toast('Outras sessões encerradas'); refresh() }, e => toast(e.message, 'error'))
        }
      }}>Encerrar as outras</Button>
    )}>
      {query.isLoading ? <Loading /> : (
        <ul className="divide-y divide-border">
          {(query.data || []).map(s => {
            const d = deviceName(s.userAgent)
            return (
              <li key={s.id} className="flex items-center gap-3 px-4 py-3">
                {d.mobile ? <Smartphone className="size-5 text-text-3" /> : <Monitor className="size-5 text-text-3" />}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">{d.label}{s.current && <Badge tone="accent">Esta sessão</Badge>}</div>
                  <div className="text-xs text-text-3">{s.ip || 'IP desconhecido'} · entrou em {formatDateTime(s.createdAt)} · ativo {timeAgo(s.lastSeenAt)}</div>
                </div>
                {!s.current && (
                  <Button size="sm" variant="ghost" className="text-danger" onClick={() =>
                    del(`/auth/sessions/${s.id}`).then(() => { toast('Sessão encerrada'); refresh() }, e => toast(e.message, 'error'))}>
                    Encerrar
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}

// Senha master: entrar no painel sem esperar o PIN do WhatsApp
const MasterPassword = () => {
  const { toast, confirm } = useUi()
  const status = useQuery({ queryKey: ['panel-password'], queryFn: () => get<{ hasPassword: boolean }>('/auth/password') })
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [busy, setBusy] = useState(false)
  const has = !!status.data?.hasPassword
  const error = password && password.length < 8 ? 'Pelo menos 8 caracteres.'
    : repeat && repeat !== password ? 'As senhas não batem.' : ''

  const save = async () => {
    setBusy(true)
    await put('/auth/password', { password }).then(() => {
      toast(has ? 'Senha master trocada' : 'Senha master criada')
      setPassword('')
      setRepeat('')
      status.refetch()
    }, e => toast(e.message, 'error'))
    setBusy(false)
  }

  const remove = async () => {
    if (!await confirm({ title: 'Remover a senha master?', message: 'O login volta a ser só pelo PIN no WhatsApp.', confirmLabel: 'Remover', danger: true })) return
    await del('/auth/password').then(() => { toast('Senha master removida'); status.refetch() }, e => toast(e.message, 'error'))
  }

  return (
    <Card title="Senha master" action={has && (
      <Button size="sm" variant="ghost" className="text-danger" onClick={remove}>Remover</Button>
    )}>
      {status.isLoading ? <Loading /> : (
        <div className="space-y-3">
          <p className="text-sm text-text-2">
            {has ? 'Ativa. Na tela de login, entre com o seu número e esta senha, sem esperar o PIN.'
              : 'Crie uma senha para entrar no painel sem precisar do PIN pelo WhatsApp.'}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={has ? 'Nova senha' : 'Senha'}>
              <Input type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} />
            </Field>
            <Field label="Repita a senha">
              <Input type="password" autoComplete="new-password" value={repeat} onChange={e => setRepeat(e.target.value)} />
            </Field>
          </div>
          {error && <p className="text-sm text-danger">{error}</p>}
          <Button size="sm" variant="primary" icon={<LockKeyhole className="size-4" />} loading={busy}
            disabled={!!error || password.length < 8 || repeat !== password} onClick={save}>
            {has ? 'Trocar senha' : 'Criar senha'}
          </Button>
        </div>
      )}
    </Card>
  )
}

type PairMode = 'qr' | 'code'

// Renovar a sessão do WhatsApp: desconecta o aparelho atual, apaga a sessão e gera QR Code ou código de pareamento
const RenewSession = ({ open, onClose, defaultPhone }: { open: boolean, onClose: () => void, defaultPhone?: string }) => {
  const { toast } = useUi()
  const [mode, setMode] = useState<PairMode>('qr')
  const [phone, setPhone] = useState(defaultPhone ?? '')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open && defaultPhone) setPhone(p => p || defaultPhone)
  }, [open, defaultPhone])

  const submit = async () => {
    setBusy(true)
    await post('/system/session/reset', { mode, phone }).then(() => {
      toast(mode === 'code' ? 'Sessão renovada. Gerando o código...' : 'Sessão renovada. Gerando o QR Code...', 'info')
      onClose()
    }, e => toast(e.message, 'error'))
    setBusy(false)
  }

  return (
    <Modal open={open} onClose={onClose} title="Renovar sessão do WhatsApp" size="sm"
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancelar</Button>
        <Button variant="danger" loading={busy} icon={<RefreshCcw className="size-4" />}
          disabled={mode === 'code' && phone.replace(/\D/g, '').length < 10} onClick={submit}>Renovar</Button>
      </>}>
      <div className="space-y-4">
        <p className="text-sm text-text-2">
          Desconecta o aparelho atual (se ainda estiver conectado), apaga a sessão salva e começa uma nova.
          O bot fica offline até você conectar de novo.
        </p>
        <Tabs<PairMode> value={mode} onChange={setMode} items={[
          { value: 'qr', label: <span className="flex items-center gap-1.5"><QrCode className="size-4" /> QR Code</span> },
          { value: 'code', label: <span className="flex items-center gap-1.5"><KeyRound className="size-4" /> Código</span> }
        ]} />
        {mode === 'code' && (
          <Field label="Número do WhatsApp do bot" help="Com DDI e DDD, só números. Ex.: 5581999999999">
            <Input inputMode="numeric" value={phone} onChange={e => setPhone(e.target.value)} placeholder="5581999999999" />
          </Field>
        )}
      </div>
    </Modal>
  )
}

const PairingCode = ({ refreshKey }: { refreshKey: number }) => {
  const code = useQuery({ queryKey: ['pairing-code', refreshKey], queryFn: () => get<{ code: string }>('/system/pairing-code'),
    retry: false })
  if (!code.data) return <Spinner className="mx-auto" />
  const c = code.data.code
  return <div className="font-mono text-3xl font-semibold tracking-[0.2em] select-all">{c.slice(0, 4)}-{c.slice(4)}</div>
}

export default function SystemPage() {
  const { user } = useAuth()
  const { toast, confirm } = useUi()
  const live = useLiveState()
  const [qrKey, setQrKey] = useState(0)
  const [renewOpen, setRenewOpen] = useState(false)
  const [toggling, setToggling] = useState(false)
  const status = useQuery({ queryKey: ['system-status'], queryFn: () => get<SystemStatus>('/system/status'), refetchInterval: 10_000 })

  useEffect(() => {
    if (live.enabled && live.whatsapp !== 'open') {
      const t = setInterval(() => setQrKey(k => k + 1), 15_000)
      return () => clearInterval(t)
    }
  }, [live.whatsapp, live.enabled])

  const s = status.data
  const restart = async () => {
    if (!await confirm({ title: 'Reiniciar o bot?', message: 'O bot fica fora do ar por alguns segundos e volta sozinho.', confirmLabel: 'Reiniciar' })) return
    await post('/system/restart').then(() => toast('Reiniciando... o painel reconecta sozinho', 'info'), e => toast(e.message, 'error'))
  }

  const toggleSession = async () => {
    const enable = !live.enabled
    if (!enable && !await confirm({
      title: 'Desativar a sessão do WhatsApp?',
      message: 'O bot sai do WhatsApp e para de pedir QR Code. A sessão salva não é apagada: ao ativar de novo, ' +
        'ele tenta reconectar com ela. O painel continua funcionando.',
      confirmLabel: 'Desativar',
      danger: true
    })) return
    setToggling(true)
    await post('/system/session/enabled', { enabled: enable }).then(
      () => toast(enable ? 'Sessão ativada. Conectando ao WhatsApp...' : 'Sessão do WhatsApp desativada', 'info'),
      e => toast(e.message, 'error'))
    setToggling(false)
  }

  return (
    <Page>
      <PageHeader title="Sistema e logs"
        actions={user?.isOwner && <Button variant="outline" icon={<RotateCw className="size-4" />} onClick={restart}>Reiniciar bot</Button>} />
      {!s ? <Loading /> : (
        <div className="grid gap-5 lg:grid-cols-3">
          <Card title="WhatsApp">
            <div className="flex items-center gap-2">
              <span className={clsx('size-2.5 rounded-full', !live.enabled ? 'bg-text-3' : live.whatsapp === 'open' ? 'bg-accent' : live.whatsapp === 'connecting' ? 'bg-warning' : 'bg-danger')} />
              <span className="font-medium">{!live.enabled ? 'Desativado' : live.whatsapp === 'open' ? 'Conectado' : live.whatsapp === 'connecting' ? 'Conectando' : 'Desconectado'}</span>
              <span className="text-sm text-text-3">desde {formatDateTime(s.connection.since)}</span>
            </div>
            {s.me && <div className="mt-2 text-sm text-text-2">{s.me.name} · {formatPhone(s.me.phone)}</div>}
            {live.whatsapp !== 'open' && live.reason && <p className="mt-2 text-sm text-warning">{live.reason}</p>}
            {live.enabled && live.whatsapp !== 'open' && user?.isOwner && (live.hasPairingCode ? (
              <div className="mt-4 text-center">
                <PairingCode refreshKey={qrKey} />
                <p className="mt-2 text-xs text-text-3">
                  No celular do bot: WhatsApp › Aparelhos conectados › Conectar aparelho › Conectar com número de telefone
                </p>
              </div>
            ) : live.hasQr ? (
              <div className="mt-4 text-center">
                <img key={qrKey} src={`${API_BASE}/system/qr?k=${qrKey}`} alt="QR Code" className="mx-auto w-56 rounded-lg bg-white p-2" />
                <p className="mt-2 text-xs text-text-3">No celular do bot: WhatsApp › Aparelhos conectados › Conectar aparelho</p>
                <p className="mt-1 text-xs text-text-3">Se ninguém ler em 5 minutos, a sessão é desativada sozinha.</p>
              </div>
            ) : (
              <div className="mt-4 flex items-center justify-center gap-2 text-sm text-text-3">
                <Spinner className="size-4" /> Aguardando o WhatsApp...
              </div>
            ))}
            {user?.isOwner && (
              <div className="mt-4 flex flex-col gap-2">
                <Button size="sm" variant={live.enabled ? 'outline' : 'primary'} className="w-full" loading={toggling}
                  icon={live.enabled ? <PowerOff className="size-4" /> : <Power className="size-4" />} onClick={toggleSession}>
                  {live.enabled ? 'Desativar sessão' : 'Ativar sessão'}
                </Button>
                <Button size="sm" variant="outline" className="w-full" icon={<RefreshCcw className="size-4" />}
                  onClick={() => setRenewOpen(true)}>
                  Renovar sessão
                </Button>
              </div>
            )}
            <RenewSession open={renewOpen} onClose={() => setRenewOpen(false)} defaultPhone={s.me?.phone} />
          </Card>
          <Card title="Bot">
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between"><dt className="text-text-3">Versão</dt><dd>v{s.bot.version}</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">Comandos ativos</dt><dd>{s.bot.commands}</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">No ar há</dt><dd>{formatDuration((Date.now() - s.startedAt) / 1000)}</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">Memória do processo</dt><dd>{s.process.memoryMb} MB</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">Node</dt><dd>{s.process.node}</dd></div>
            </dl>
          </Card>
          <Card title="Servidor">
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between"><dt className="text-text-3">Carga (1/5/15 min)</dt><dd className="tabular">{s.host.loadavg.map(l => l.toFixed(2)).join(' / ')}</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">Memória livre</dt><dd>{(s.host.freeMemMb / 1024).toFixed(1)} de {(s.host.totalMemMb / 1024).toFixed(1)} GB</dd></div>
              <div className="flex justify-between"><dt className="text-text-3">Ligado há</dt><dd>{formatDuration(s.host.uptime)}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-text-3">Admins no painel</dt>
                <dd className="flex flex-wrap justify-end gap-1">{s.onlineAdmins.map(a => <Badge key={a} tone="accent">{formatPhone(a)}</Badge>)}</dd></div>
            </dl>
          </Card>
          {user?.isOwner && <div className="lg:col-span-3"><MasterPassword /></div>}
          <div className="lg:col-span-3"><Sessions /></div>
          <div className="lg:col-span-3"><Logs /></div>
        </div>
      )}
    </Page>
  )
}
