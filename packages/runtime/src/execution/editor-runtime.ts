/** The Vite application build erases optional editor paths. Direct source and development keep them. */
declare const LIVA_EDITOR_RUNTIME: boolean

export const editorRuntime = typeof LIVA_EDITOR_RUNTIME === 'undefined' || LIVA_EDITOR_RUNTIME
