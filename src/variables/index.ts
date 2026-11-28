import type { CompanionVariableDefinition } from '@companion-module/base'
import type { CltProcessorType } from '../common/types'
import { logger } from '../common/log'
import { FEEDBACK_ID } from '../common/feedback-ids'
import { isCmdOpSupported, type DeviceIdentity } from '../common/cmd-support'
import { resolveDeviceModel } from '../common/device-models'
import { CMD } from '../common/commands'
import { INITIAL_SCREEN_COMMANDS, POLL_CATALOG } from './initial'
import { getSpecsByCmd } from './core/registry'
import type { ScreenGroupSlot } from './screen-groups'
import { publishVariableId } from './publish'

/**
 * String-Protocol variables aggregator.
 *
 * Responsibilities:
 *  - Build variable definitions from the initial poll catalog, filtered
 *    by get-side command support. Screen-group cmds publish one id per
 *    group; device cmds publish the leaf once. Companion only renders
 *    variables the current device can actually populate.
 *  - Install a `setVariableValues` hook that get-actions call to write
 *    values back; this is the single dispatch point so we can extend later
 *    (logging / change detection) without touching every callback.
 */

const FREEZE_ENABLE_KEY = /^sg_\d+_freeze_enable$/
const BLACKOUT_ENABLE_KEY = /^sg_\d+_blackout_enable$/
const LOW_GRAY_ENABLE_KEY = /^sg_\d+_low_gray_enable$/

/**
 * Build the published variable-definition map for a device and screen-group
 * slots. A definition exists only for an initial catalog entry whose get side
 * is supported. Once the screen-group list is known, the count variable is
 * published even though `pr_group` itself is not polled.
 */
export function listPublishedVariables(
  device: DeviceIdentity,
  slots: readonly ScreenGroupSlot[],
  groupListKnown: boolean
): Record<string, { name: string }> {
  const out: Record<string, { name: string }> = {}
  const family = resolveDeviceModel(device.protocol, device.modelByte)?.family
  for (const entry of POLL_CATALOG) {
    if (entry.phase !== 'initial' || entry.scope !== 'device') continue
    if (!isCmdOpSupported(entry.cmd, 'get', device)) continue
    for (const spec of getSpecsByCmd(entry.cmd)) {
      if (family !== undefined && spec.exceptFamilies?.includes(family)) continue
      out[publishVariableId('device', spec.variableId)] = { name: spec.displayName }
    }
  }
  const screenCommands = new Set(INITIAL_SCREEN_COMMANDS)
  for (const slot of slots) {
    if (!screenCommands.has(slot.cmd) || !isCmdOpSupported(slot.cmd, 'get', device)) continue
    for (const spec of getSpecsByCmd(slot.cmd)) {
      if (family !== undefined && spec.exceptFamilies?.includes(family)) continue
      out[publishVariableId('screen-group', spec.variableId, slot.gid)] = { name: spec.displayName }
    }
  }
  if (groupListKnown) {
    const spec = getSpecsByCmd(CMD.PR_GROUP)[0]
    if (spec) out[publishVariableId('device', spec.variableId)] = { name: spec.displayName }
  }
  return out
}

/**
 * Module-style installer: takes the InstanceBase (ProcessorBase subset)
 * and wires `setVariableDefinitions` for the supported subset. Returns a
 * stable `setVariableValues` function that get-actions can call to write
 * back values.
 *
 * Re-call this whenever the device identity changes (probe confirms a new
 * model, or the user re-configures the host) to refresh the definition set.
 */
export function setupVariables(
  context: CltProcessorType,
  readScreenGroups: () => { slots: readonly ScreenGroupSlot[]; groupListKnown: boolean }
): {
  setVariableValues: (values: Record<string, number | string | boolean | object>) => void
  refresh: () => void
} {
  // Lazy bind to InstanceBase methods: the ProcessorBase type doesn't expose
  // setVariableDefinitions/setVariableValues directly, but the InstanceBase
  // runtime does. We cast through `unknown` to avoid widening the public
  // surface (these are Companion Module API methods, not application state).
  const ib = context as unknown as {
    setVariableDefinitions: (defs: Record<string, CompanionVariableDefinition>) => void
    setVariableValues: (values: Record<string, string | number | boolean | object>) => void
  }

  function applyDefinitions(): void {
    const screen = readScreenGroups()
    const defs = listPublishedVariables(
      { protocol: context.state.protocol, modelByte: context.state.modelByte },
      screen.slots,
      screen.groupListKnown
    )
    try {
      ib.setVariableDefinitions(defs)
      logger.info(
        `Variables registered: ${Object.keys(defs).length} (modelByte=${context.state.modelByte ?? 'unresolved'})`
      )
    } catch (err) {
      logger.error(`setVariableDefinitions failed: ${(err as Error).message ?? String(err)}`)
    }
  }

  function setVariableValues(values: Record<string, number | string | boolean | object>): void {
    // Composite variables (e.g. `layer: {layer, x, y, width, height}`) are JSON
    // objects. CompanionVariableValue accepts JsonValue, including objects.
    try {
      ib.setVariableValues(values)
    } catch (err) {
      logger.warn(`setVariableValues failed: ${(err as Error).message ?? String(err)}`)
    }
    const keys = Object.keys(values)
    // Freeze, blackout, and low gray feedbacks read these variables. Refresh the
    // button style when a poll or get writes the enable flag for any screen group.
    if (keys.some((key) => FREEZE_ENABLE_KEY.test(key))) {
      context.checkFeedbacks(FEEDBACK_ID.FREEZE_SCREEN)
    }
    if (keys.some((key) => BLACKOUT_ENABLE_KEY.test(key))) {
      context.checkFeedbacks(FEEDBACK_ID.BLACKOUT)
    }
    if (keys.some((key) => LOW_GRAY_ENABLE_KEY.test(key))) {
      context.checkFeedbacks(FEEDBACK_ID.LOW_GRAY)
    }
  }

  // First install.
  applyDefinitions()

  return {
    setVariableValues,
    refresh: applyDefinitions
  }
}

export { VARIABLE_ID } from './core/ids'
