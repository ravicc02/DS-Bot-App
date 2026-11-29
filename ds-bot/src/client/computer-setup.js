const stages = ['install', 'start', 'prepare', 'prepared']

export async function runPrivateDesktopSetup({ readStage, tasks, signal }) {
  async function read() {
    signal.throwIfAborted()
    const stage = await readStage()
    signal.throwIfAborted()
    return stage
  }

  let stage = await read()
  for (const [index, next] of stages.entries()) {
    if (stage === 'rebuild' && next === 'prepare') {
      if (!await tasks.rebuild()) return
    } else if (stage === next) {
      if (!await tasks[next]()) return
    } else continue

    if (next === 'prepared') return
    stage = await read()
    const rank = stages.indexOf(stage === 'rebuild' ? 'prepare' : stage)
    if (rank <= index) throw new Error('The private desktop setup did not finish this step. Check the status and try again.')
  }
}

const phaseStarts = {
  install: { 'enabling-wsl': 5 },
  start: {
    'checking-runtime': 5, 'checking-cua-runtime-archive': 10, 'importing-cua-runtime': 35,
    'initializing-runtime': 30, 'starting-runtime': 55, 'starting-cua-runtime': 65,
    'waiting-runtime': 75, 'enabling-runtime-limits': 90,
  },
  prepare: {
    'preparing-desktop': 0, 'checking-runtime': 5, 'checking-image-archive': 10,
    'building-image': 15, 'downloading-image': 15, 'importing-image': 40, 'checking-image': 95,
  },
  create: {
    'restarting-desktop': 0, 'checking-container': 5, 'creating-container': 25, 'updating-resources': 35,
    'starting-container': 55, 'waiting-desktop': 70, 'connecting-driver': 90, 'capturing-frame': 95,
  },
}
const measuredEnds = {
  'checking-cua-runtime-archive': 35, 'checking-image-archive': 40, 'building-image': 95, 'importing-image': 95,
}

export function desktopProgressPercent(operation, phase, detail, previous = 0) {
  const key = ['desktop', 'restart'].includes(operation) ? 'create' : operation === 'rebuild' ? 'prepare' : operation
  const start = phaseStarts[key]?.[phase]
  if (typeof start !== 'number') return previous
  const end = measuredEnds[phase] ?? start
  const { step, total } = detail ?? {}
  const fraction = Number.isFinite(step) && Number.isFinite(total) && total > 0 ? Math.min(1, Math.max(0, step / total)) : 0
  return Math.max(previous, Math.floor(start + (end - start) * fraction))
}
