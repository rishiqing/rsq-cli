import { runAutomaticUpgrade } from './release.js'

// This entry point has no CLI output. The caller runs it as a detached worker.
await runAutomaticUpgrade().catch(() => {})
