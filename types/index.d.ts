export type SecretfogState = { isOff: boolean; masked: number; vaultDirs: string[] }

declare module 'claude-code' {
  interface PluginState {
    secretfog: { isOff: boolean; masked: number; vaultDirs: string[] }
  }
}
