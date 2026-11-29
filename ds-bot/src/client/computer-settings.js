import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { computerError } from './computer-error.js'
import { desktopProgressPercent, runPrivateDesktopSetup } from './computer-setup.js'
import { writeClipboard } from './dsh-primitives.js'
import { CheckIcon, CloseIcon } from './icons.js'
import { Segmented, useLinger } from './motion.js'
import { t } from './i18n.js'

const installCommands = {
  'cua-wsl': 'wsl --install --no-distribution',
  docker: 'winget install --exact --id Docker.DockerDesktop',
  podman: 'winget install --exact --id RedHat.Podman-Desktop',
}

const OPERATION_PROGRESS = {
  install: 'Enabling WSL 2…', start: 'Checking desktop runtime…',
  prepare: 'Preparing the private desktop…', rebuild: 'Preparing the private desktop…',
  create: 'Loading desktop…', desktop: 'Loading desktop…', restart: 'Loading desktop…',
}

const PHASES = {
  'enabling-wsl': 'Enabling WSL 2…',
  'preparing-desktop': 'Preparing the private desktop…', 'restarting-desktop': 'Restarting the private desktop…',
  'checking-runtime': 'Checking desktop runtime…', 'initializing-runtime': 'Initializing the Podman machine…',
  'checking-cua-runtime-archive': 'Checking the bundled desktop runtime…', 'importing-cua-runtime': 'Importing the bundled desktop runtime…',
  'starting-cua-runtime': 'Starting the desktop service…', 'starting-runtime': 'Starting the Podman machine…', 'waiting-runtime': 'Waiting for the desktop service…',
  'enabling-runtime-limits': 'Enabling desktop resource limits…',
  'building-image': 'Building desktop image…', 'checking-image-archive': 'Checking the bundled desktop image…',
  'importing-image': 'Importing desktop image…',
  'downloading-image': 'Downloading desktop image…', 'checking-image': 'Verifying desktop image…',
  'checking-container': 'Checking desktop instance…', 'creating-container': 'Creating desktop instance…',
  'updating-resources': 'Applying desktop resource limits…',
  'starting-container': 'Starting desktop instance…', 'waiting-desktop': 'Waiting for the desktop to load…',
  'connecting-driver': 'Connecting to the desktop…', 'capturing-frame': 'Getting the first frame…',
}

function SetupDialog({ close, leaving, steps, managing, details, toggleDetails, check, busy, feedback, continueSetup, trigger, children }) {
  const dialog = useRef(null)
  useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => {
      node.close()
      // The closing animation makes the focused dialog content inert before it unmounts.
      queueMicrotask(() => trigger.current?.focus({ preventScroll: true }))
    }
  }, [trigger])
  return h('dialog', {
    className: 'bt-computer-setup', ref: dialog, 'data-leaving': leaving || undefined,
    'aria-labelledby': 'bt-computer-setup-title', 'data-managing': managing || undefined,
    onKeyDown: event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    },
    onCancel: event => { event.preventDefault(); close() },
  }, h('div', { className: 'bt-computer-setup-layout', inert: leaving || undefined },
    h('header', null,
      h('h3', { id: 'bt-computer-setup-title' }, t(managing ? 'Manage private desktop' : 'Set up a private desktop')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
    h('div', { className: 'bt-computer-setup-body' },
      managing ? null : h('ol', { className: 'bt-computer-steps' }, steps.map(({ label, done, action, hint, extra }, index) =>
        h('li', { key: label, 'data-done': done || undefined, 'data-current': !done && steps.findIndex(step => !step.done) === index || undefined },
          h('span', { className: 'bt-computer-step-mark', role: 'img', 'aria-label': done ? t('Done') : `${index + 1}` }, done ? h(CheckIcon) : index + 1),
          h('div', { className: 'bt-computer-step-copy' },
            h('span', null, t(label)),
            hint ? h('span', { className: 'bt-set-hint' }, t(hint)) : null,
            action ? h('div', { className: 'bt-computer-step-actions' }, action) : null, extra)))),
      managing || details ? children : null),
    feedback,
    h('footer', null,
      managing ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': details, onClick: toggleDetails }, t(details ? 'Hide details' : 'Show details')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Close')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm' + (continueSetup ? '' : ' bt-computer-check'), onClick: check, disabled: busy }, t('Refresh status')),
      continueSetup ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-computer-check',
        onClick: continueSetup, disabled: busy }, t('Open private desktop')) : null)))
}

export function ComputerSettings({ Section, Row, bots, privateSetup = false, onContinue }) {
  const bridge = globalThis.window?.dsBotApp?.computer
  const [stage, setStage] = useState(null)
  const [idle, setIdle] = useState('')
  const [memory, setMemory] = useState('')
  const [cpuCount, setCpuCount] = useState('')
  const [settings, setSettings] = useState(null)
  const [instances, setInstances] = useState(null)
  const [inventoryError, setInventoryError] = useState('')
  const botIds = JSON.stringify(bots.map(bot => bot.id).sort())
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState(null)
  const operation = useRef(null)
  const setupAbort = useRef(null)
  const attemptedSetup = useRef(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(null)
  const [setupFrame, setSetupFrame] = useState(null)
  const [checkBot, setCheckBot] = useState('')
  const [open, setOpen] = useState(privateSetup ? 'setup' : null)
  const [details, setDetails] = useState(false)
  const setupButton = useRef(null)
  const [shown, leaving] = useLinger(open, 160)
  useEffect(() => {
    if (!bridge?.settings) return undefined
    let active = true
    const report = failure => { if (active) setError(computerError(failure)) }
    void bridge.settings('read').then(result => {
      if (active) {
        setSettings(result)
        setIdle(String(result.idleMinutes))
        setMemory(String(result.limits.memoryGb))
        setCpuCount(String(result.limits.cpus))
      }
    }, report)
    return () => { active = false }
  }, [bridge])

  useEffect(() => {
    if (!bridge?.settings || open === 'setup') return undefined
    let active = true
    void readStatus(bridge, botIds).then(result => {
      if (active && !operation.current) applyStatus(result)
    }, failure => { if (active && !operation.current) setError(computerError(failure)) })
    return () => { active = false }
  }, [bridge, botIds, open])

  useEffect(() => bridge?.onProgress?.(value => {
    const current = operation.current
    if (value.id !== current?.id || setupAbort.current?.signal.aborted || !Object.hasOwn(PHASES, value.phase)) return
    const { op } = current
    setProgress(previous => ({ phase: value.phase, percent: desktopProgressPercent(op, value.phase, value.detail, previous?.percent) }))
  }), [bridge])

  useEffect(() => () => {
    setupAbort.current?.abort()
    attemptedSetup.current = false
  }, [])

  useEffect(() => {
    if (!bridge?.settings || open !== 'setup' || busy || attemptedSetup.current) return
    startSetup()
  }, [bridge, open, busy, botIds])

  const awaitingConfirmation = (busy === 'rebuild' || busy === 'restart') && !progress

  useEffect(() => {
    if (!setupFrame || !bridge?.settings) return undefined
    let active = true
    void bridge.settings('inventory', JSON.parse(botIds)).then(result => {
      if (!active) return
      setInstances(result)
      setInventoryError('')
      if (!result.some(instance => instance.id === setupFrame.id && instance.running)) setSetupFrame(null)
    }, failure => { if (active) setInventoryError(computerError(failure)) })
    return () => { active = false }
  }, [bridge, botIds, setupFrame])

  if (!bridge?.settings) return null
  async function run(op, action, success) {
    if (operation.current) return
    const id = showOperation(op)
    setError('')
    setNotice('')
    setPreview(null)
    try {
      if (await action(id) && success) setNotice(success)
    } catch (failure) {
      setError(computerError(failure))
    } finally {
      operation.current = null
      setBusy('')
    }
  }
  function showOperation(op) {
    const id = globalThis.crypto.randomUUID()
    operation.current = { id, op }
    setBusy(op)
    setProgress(null)
    return id
  }
  const button = (label, action, disabled = !!busy) => h('button', { className: 'bt-soft bt-soft-sm', type: 'button', disabled, onClick: action }, t(label))
  function applyStatus(result) {
    setStage(result.stage)
    setInstances(result.instances)
    setInventoryError(result.inventoryError ?? '')
    if (result.stage !== 'prepared') setOpen(mode => mode === 'manage' ? 'setup' : mode)
    setSetupFrame(frame => {
      if (result.stage !== 'prepared' || (result.instances && !result.instances.some(instance => instance.id === frame?.id && instance.running))) return null
      return frame
    })
  }
  async function recheck() {
    applyStatus(await readStatus(bridge, botIds))
    return true
  }
  function savePolicy(privateMode, maxInstances) {
    setSetupFrame(null)
    void run('save', async () => {
      setSettings(await bridge.settings('policy', { privateMode, maxInstances }))
      if (privateMode !== settings.privateMode) await recheck()
      return true
    }, 'Saved')
  }
  const memoryGb = Number(memory)
  const cpus = Number(cpuCount)
  const canSaveLimits = settings && Number.isInteger(memoryGb) && memoryGb >= 2 && memoryGb <= 128
    && Number.isInteger(cpus) && cpus >= 1 && cpus <= 64
    && (memoryGb !== settings.limits.memoryGb || cpus !== settings.limits.cpus)
  const runtimeRunning = ['prepare', 'rebuild', 'prepared'].includes(stage)
  const runtimeInstalled = stage === 'start' || runtimeRunning
  const running = instances?.filter(instance => instance.running).length
  const prepared = stage === 'prepared'
  const podman = settings?.runtime === 'podman'
  const bundled = settings?.runtime === 'cua-wsl'
  const installCommand = installCommands[settings?.runtime]
  const perBot = settings?.privateMode === 'per-bot'
  const pooled = settings?.privateMode === 'pool'
  const startupBot = perBot ? (bots.find(bot => bot.id === checkBot) ?? bots[0]) : undefined
  const startupSeat = pooled ? Number(checkBot) > 0 && Number(checkBot) <= settings.maxInstances ? Number(checkBot) : 1 : undefined
  const seatLabel = seat => `${t('Pool desktop')} ${seat}`
  const instanceOperator = instance => instance.seat ? `pool-seat-${instance.seat}` : instance.botId ?? null
  const setupOperator = startupSeat ? `pool-seat-${startupSeat}` : startupBot?.id ?? null
  const setupLabel = startupSeat ? seatLabel(startupSeat) : startupBot?.name ?? t('Private desktop')
  function copyInstallCommand() {
    void run('copy', async () => {
      if (!await writeClipboard(installCommand)) throw new Error('Could not copy. Select the text below and copy it.')
      return true
    }, 'Copied')
  }
  function prepare(rebuild) {
    setSetupFrame(null)
    void run(rebuild ? 'rebuild' : 'prepare', async id => {
      if (!await bridge.setup(rebuild, id)) return false
      await recheck()
      return true
    })
  }
  function stop(instance) {
    setSetupFrame(null)
    void run('stop', async () => {
      const stopped = instance ? await bridge.settings('stop-instance', instance.scope) : await bridge.settings('stop')
      if (!stopped) return false
      await recheck()
      return true
    }, instance ? 'The private desktop stopped.' : 'The private desktops stopped.')
  }
  function remove(instance) {
    setSetupFrame(null)
    void run('delete', async () => {
      if (!await bridge.settings('delete-instance', { scope: instance.scope, id: instance.id })) return false
      await recheck()
      return true
    }, 'The private desktop was deleted.')
  }
  function start(instance, restart) {
    void run(restart ? 'restart' : 'desktop', async id => {
      if (!await bridge.settings(restart ? 'restart-instance' : 'start-instance', instanceOperator(instance), id)) return false
      await recheck()
      return true
    }, 'The private desktop is running.')
  }
  function startSetup() {
    if (operation.current) return
    attemptedSetup.current = true
    const controller = new AbortController()
    setupAbort.current = controller
    const { signal } = controller
    void run('check', async () => {
      try {
        const config = await bridge.settings('read')
        signal.throwIfAborted()
        setSettings(config)
        await runPrivateDesktopSetup({
          signal,
          readStage: async () => {
            const result = await readStatus(bridge, botIds)
            signal.throwIfAborted()
            applyStatus(result)
            if (result.inventoryError) throw new Error(result.inventoryError)
            return result.stage
          },
          tasks: {
            install: async () => {
              if (config.runtime !== 'cua-wsl') return false
              return bridge.settings('enable-wsl', null, showOperation('install'))
            },
            start: () => bridge.settings('start', null, showOperation('start')),
            prepare: () => bridge.setup(false, showOperation('prepare')),
            rebuild: () => bridge.setup(true, showOperation('rebuild')),
            prepared: async () => {
              const bot = config.privateMode === 'per-bot' ? (bots.find(entry => entry.id === checkBot) ?? bots[0]) : undefined
              const seat = config.privateMode === 'pool' ? Math.max(1, Math.min(Number(checkBot) || 1, config.maxInstances)) : undefined
              if (config.privateMode === 'per-bot' && !bot) return false
              const operator = seat ? `pool-seat-${seat}` : bot?.id ?? null
              const desktop = await bridge.settings('start-instance', operator, showOperation('create'))
              signal.throwIfAborted()
              if (desktop) setSetupFrame({ id: desktop.id, image: desktop.image, label: seat ? seatLabel(seat) : bot?.name ?? t('Private desktop') })
              return Boolean(desktop)
            },
          },
        })
      } catch (failure) {
        if (!signal.aborted) throw failure
      } finally {
        if (setupAbort.current === controller) setupAbort.current = null
      }
    })
  }
  function closeSetup() {
    setupAbort.current?.abort()
    attemptedSetup.current = false
    setOpen(null)
  }
  function selectStartupDesktop() {
    if (pooled) return h('select', {
      className: 'bt-select', 'aria-label': t('Pool desktop'), value: startupSeat, disabled: !!busy,
      onChange: event => { setCheckBot(event.target.value); setPreview(null); setSetupFrame(null) },
    }, Array.from({ length: settings.maxInstances }, (_, index) =>
      h('option', { key: index + 1, value: index + 1 }, seatLabel(index + 1))))
    return perBot && startupBot ? h('select', {
    className: 'bt-select', 'aria-label': t('Bot for startup check'), value: startupBot.id, disabled: !!busy,
    onChange: event => { setCheckBot(event.target.value); setPreview(null); setSetupFrame(null) },
    }, bots.map(bot => h('option', { key: bot.id, value: bot.id }, bot.name))) : null
  }
  function viewScreen(scope, operator, label) {
    if (preview?.scope === scope) {
      setPreview(null)
      return
    }
    void run('check', async () => {
      const image = await bridge.settings(scope === 'startup' ? 'startup' : 'preview-instance', operator)
      setPreview({ scope, label, image })
      return true
    }, scope === 'startup' ? 'The private desktop started and returned a screenshot.' : undefined)
  }
  const previewImage = frame => h('img', {
    className: 'bt-computer-settings-preview', alt: frame.label,
    src: `data:${frame.image.mediaType};base64,${frame.image.data}`,
  })
  const previewFor = scope => preview?.scope === scope ? previewImage(preview) : null
  const visibleInstances = instances && prepared && settings?.privateMode === 'shared' && !instances.some(instance => instance.scope === null)
    ? [{ scope: null, running: false }, ...instances] : instances
  const listedInstances = instances && prepared && pooled
    ? [...Array.from({ length: settings.maxInstances }, (_, index) => index + 1).filter(seat => !instances.some(instance => instance.seat === seat))
      .map(seat => ({ scope: `pool-seat-${seat}`, seat, running: false })), ...instances]
      .sort((a, b) => (a.seat ?? Infinity) - (b.seat ?? Infinity))
    : visibleInstances
  const minutes = Number(idle)
  const invalid = idle === '' || !Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1440

  const setupReady = prepared && Boolean(setupFrame)
  const progressView = fallback => {
    if (awaitingConfirmation) return h('div', { className: 'bt-computer-progress' },
      h('div', { role: 'status' }, t('Waiting for confirmation…')))
    const label = t(PHASES[progress?.phase] ?? fallback)
    const percent = progress?.percent ?? 0
    return h('div', { className: 'bt-computer-progress' },
      h('div', { role: 'status' }, label),
      h('span', { className: 'bt-computer-percent' }, `${percent}%`),
      h('progress', { 'aria-label': label, value: percent, max: 100 }))
  }
  const canManage = prepared && Boolean(instances?.length)
  const steps = [
    { label: bundled ? 'Enable WSL 2' : 'Install the desktop runtime', done: runtimeInstalled,
      action: stage === 'install' && settings && !busy ? button(bundled ? 'WSL 2 setup guide' : podman ? 'Podman installation guide' : 'Docker Desktop installation guide',
        () => void run('guide', () => bridge.settings('install'))) : null,
      hint: stage === 'install' && settings && !busy ? (bundled ? 'Enable WSL 2, restart your computer, then check again.' : podman ? 'Install Podman Desktop with the WSL 2 backend, then return here.'
        : 'Install Docker Desktop with the WSL 2 backend, then return here.') : undefined,
      extra: busy === 'install' ? progressView(OPERATION_PROGRESS.install) : null },
    { label: 'Start the desktop runtime', done: runtimeRunning,
      hint: stage === 'start' && settings?.runtime === 'docker' && !busy ? 'Finish Docker Desktop setup and wait for the Linux engine.' : undefined,
      extra: busy === 'start' ? progressView(OPERATION_PROGRESS.start) : null },
    { label: 'Desktop preparation', done: prepared,
      extra: busy === 'prepare' || busy === 'rebuild' ? progressView(OPERATION_PROGRESS.prepare) : null },
    { label: 'Start the private desktop', done: setupReady,
      hint: prepared && perBot && !startupBot ? 'Add a Bot to check its private desktop.' : undefined,
      action: prepared && !setupReady && !busy ? selectStartupDesktop() : null,
      extra: busy === 'create' ? progressView(OPERATION_PROGRESS.create) : setupReady ? previewImage(setupFrame) : null },
  ]
  const progressOutsideSteps = OPERATION_PROGRESS[busy]
  const progressInSteps = shown === 'setup' && ['install', 'start', 'prepare', 'rebuild', 'create'].includes(busy)
  const problem = error || (!busy && inventoryError)
  const feedback = (busy && !progressInSteps) || notice || problem ? h('div', { className: 'bt-computer-feedback' },
    progressInSteps ? null : progressOutsideSteps ? progressView(progressOutsideSteps)
      : busy || notice ? h('span', { className: 'bt-muted', role: 'status' }, t(busy === 'check' && setupAbort.current ? 'Checking private desktop setup…' : busy ? 'Working…' : notice)) : null,
    problem ? h('p', { className: 'bt-error', role: 'alert' }, problem) : null) : null

  const management = h(Section, { title: t('Private desktop'), className: 'bt-computer-setup-details' },
    stage === 'install' && installCommand ? h(Row, { label: t('Install from PowerShell'),
      hint: t(bundled ? 'Run this command as administrator.' : 'If WinGet is unavailable, use the installation guide.') },
      h('code', { className: 'bt-computer-install-command' }, installCommand),
      button('Copy', copyInstallCommand)) : null,
    h(Row, { label: t('Startup check'), hint: prepared && perBot && !startupBot ? t('Add a Bot to check its private desktop.') : undefined },
      prepared ? selectStartupDesktop() : null,
      button(preview?.scope === 'startup' ? 'Hide screenshot' : 'Check startup',
        () => viewScreen('startup', setupOperator, setupLabel),
        !!busy || !settings || !prepared || (perBot && !startupBot))),
    previewFor('startup'),
    h(Row, { label: t('Running desktops') },
      h('span', { className: 'bt-muted' }, running ?? '—'),
      button('Stop desktops', () => stop(), !!busy || !running)),
    listedInstances?.map(instance => {
      const canStart = prepared && (instance.seat ? pooled && instance.seat <= settings.maxInstances
        : instance.scope === null ? settings?.privateMode === 'shared' : perBot && instance.botId)
      const name = instance.seat ? seatLabel(instance.seat) : instance.scope === null ? t('Shared private desktop')
        : bots.find(bot => bot.id === instance.botId)?.name ?? t('Former Bot')
      return h(Fragment, { key: instance.scope ?? 'shared' },
        h(Row, { className: 'bt-computer-instance', label: name },
          h('span', { className: 'bt-muted' }, t(instance.running ? 'Desktop running' : 'Desktop stopped')),
          instance.running ? button('Stop this desktop', () => stop(instance)) : null,
          canStart ? button(instance.running ? 'Restart desktop' : 'Start desktop', () => start(instance, instance.running)) : null,
          instance.running && prepared && (instance.scope === null || instance.botId || instance.seat)
            ? button(preview?.scope === instance.scope ? 'Hide screenshot' : 'View screen',
              () => viewScreen(instance.scope, instanceOperator(instance), name)) : null,
          instance.id ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: !!busy,
            'aria-label': `${t('Delete desktop')} · ${name}`, onClick: () => remove(instance) }, t('Delete desktop')) : null),
        previewFor(instance.scope))
    }),
    h(Row, { label: t('Desktop isolation'), hint: t('Each Bot can have its own desktop, workspace, and browser profile.') },
      h(Segmented, { className: 'bt-computer-isolation', label: t('Desktop isolation'), value: settings?.privateMode ?? 'shared' },
        [['shared', 'Shared desktop'], ['per-bot', 'Desktop per Bot'], ['pool', 'Desktop pool']].map(([mode, label]) => h('button', {
          key: mode, type: 'button', 'aria-pressed': (settings?.privateMode ?? 'shared') === mode,
          disabled: !!busy || !settings, onClick: () => { if (mode !== settings.privateMode) savePolicy(mode, settings.maxInstances) },
        }, t(label))))),
    perBot || pooled ? h(Row, {
      label: t(pooled ? 'Pool size' : 'Maximum running desktops'),
      hint: t(pooled ? 'Reducing the pool size stops the pooled desktops. Their files are kept.' : 'Stopped desktops keep their workspace and browser profile.'),
    }, h('select', { className: 'bt-select', 'aria-label': t(pooled ? 'Pool size' : 'Maximum running desktops'), 'data-computer-limit': true, value: settings.maxInstances,
      disabled: !!busy, onChange: event => savePolicy(settings.privateMode, Number(event.target.value)) },
    Array.from({ length: 8 }, (_, index) => h('option', { key: index + 1, value: index + 1 }, index + 1)))) : null,
    h(Row, { label: t('Memory (GiB)'), hint: t('Resource limits apply to each private desktop on its next start.') },
      h('input', { type: 'number', className: 'bt-select', min: 2, max: 128, step: 1, value: memory,
        'aria-label': t('Memory (GiB)'), disabled: !!busy || !settings, onChange: event => setMemory(event.target.value) })),
    h(Row, { label: t('CPU cores') },
      h('input', { type: 'number', className: 'bt-select', min: 1, max: 64, step: 1, value: cpuCount,
        'aria-label': t('CPU cores'), disabled: !!busy || !settings, onChange: event => setCpuCount(event.target.value) }),
      button('Save resource limits', () => void run('save', async () => {
        setSettings(await bridge.settings('limits', { memoryGb, cpus }))
        return true
      }, 'Saved'), !!busy || !canSaveLimits)),
    h(Row, { label: t('Stop when idle'), hint: t('Minutes. Set to 0 to keep the desktop running.') },
      h('input', { type: 'number', className: 'bt-select', min: 0, max: 1440, step: 1, value: idle,
        'aria-label': t('Idle minutes'), disabled: !!busy || !settings, onChange: event => setIdle(event.target.value) }),
      button('Save', () => void run('save', async () => {
        const result = await bridge.settings('idle', minutes)
        setIdle(String(result.idleMinutes))
        setSettings(result)
        return true
      }, 'Saved'), !!busy || !settings || invalid || minutes === settings.idleMinutes)),
    prepared ? h(Row, { label: t('Desktop preparation') }, button('Rebuild desktop', () => prepare(true))) : null,
    h(Row, { label: t('Desktop isolation details'), hint: t('No host folders or ports are shared. The desktop can only access its own network loopback.') },
      h('code', { className: 'bt-computer-install-command', title: t('Persistent workspace inside the desktop') }, '/home/cua/workspace')))

  return h(Section, { title: t('Private desktop'), className: 'bt-computer-settings' },
    h(Row, { label: stage === null ? '\u2014' : t(canManage ? 'Ready' : 'Not set up') },
      h('button', { ref: setupButton, type: 'button', className: 'bt-soft bt-soft-sm',
        onClick: () => { setDetails(false); setSetupFrame(null); setOpen(canManage ? 'manage' : 'setup') },
      }, t(canManage ? 'Manage' : 'Set up'))),
    shown ? h(SetupDialog, {
      close: closeSetup, trigger: setupButton, leaving, steps, managing: shown === 'manage', details, toggleDetails: () => setDetails(value => !value),
      check: shown === 'setup' ? startSetup : () => void run('check', recheck), busy: !!busy, feedback, continueSetup: (shown === 'manage' ? canManage : setupReady) ? onContinue : undefined,
    }, management) : feedback)
}

async function readStatus(bridge, botIds) {
  const stage = await bridge.settings('readiness')
  if (stage !== 'prepared') return { stage, instances: null }
  try {
    return { stage, instances: await bridge.settings('inventory', JSON.parse(botIds)) }
  } catch (failure) {
    return { stage, instances: null, inventoryError: computerError(failure) }
  }
}
