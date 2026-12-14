import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Where the last successful check is remembered between dsh restarts.
 *
 * The updater's whole value is "it already knows a newer dsh exists"; losing
 * that on every restart means the button drops back to "check for updates"
 * until the next hourly tick. Keeping the result on disk costs one small JSON
 * file and makes the state survive restarts, including while offline.
 */
export function stateFilePath() {
  return join(homedir(), '.dsh', 'dsh-restart-update', 'state.json')
}

export function readStateFile(file = stateFilePath()) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

export function writeStateFile(data, file = stateFilePath()) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(data)}\n`)
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

export function clearStateFile(file = stateFilePath()) {
  try {
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}
