import exedev from '@exedev/sdk'
import { logger, schedules } from '@trigger.dev/sdk'
import { requireEnv } from '../lib/env'

/** Longer than any reproduction runs, so a VM this old has been left behind. */
const MAX_VM_AGE_MINUTES = 20

/**
 * Each reproduction deletes its VM when it finishes. A run that is cancelled,
 * crashes or hits maxDuration can skip that, so this sweeps up what is left.
 * The exe token only sees VMs tagged issue-bot, so nothing else is touched.
 */
export const cleanUpVms = schedules.task({
  id: 'clean-up-vms',
  cron: '*/30 * * * *',
  run: async () => {
    const exe = exedev({ token: requireEnv('EXE_TOKEN'), userAgent: 'bugworks/1.0' })
    const cutoff = Date.now() - MAX_VM_AGE_MINUTES * 60 * 1000

    const leftovers = (await exe.ls()).filter((vm) => {
      const createdAt = vm.info.createdAt ? new Date(vm.info.createdAt).getTime() : 0
      return vm.name.startsWith('repro-') && createdAt < cutoff
    })

    if (leftovers.length === 0) return { deleted: [] }

    const result = await exe.rm(leftovers)
    logger.log('Deleted leftover VMs', { result })
    return { deleted: leftovers.map((vm) => vm.name) }
  },
})
