import { mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

app.setName('Lumina Chat')

const explicitProfile = app.commandLine.getSwitchValue('user-data-dir')
const appData = app.getPath('appData')
const currentProfile = path.join(appData, 'Lumina Chat')
const legacyProfiles = [path.join(appData, 'Wao'), path.join(appData, 'xyz.chatboxapp.ce')]

// Prefer the current profile. Otherwise fall back to the most recent legacy
// profile in place, so upgrading does not require copying or moving any data.
let profile = currentProfile
if (explicitProfile) {
  profile = path.resolve(explicitProfile)
} else {
  for (const legacy of legacyProfiles) {
    const isDirectory = statSync(legacy, { throwIfNoEntry: false })?.isDirectory()
    if (
      !statSync(currentProfile, { throwIfNoEntry: false }) &&
      isDirectory
    ) {
      profile = legacy
      break
    }
  }
}

mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.setPath('sessionData', profile)