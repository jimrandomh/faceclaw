/**
 * Where the platform keystore (app/native/ssh) keeps an SSH connection's
 * password, for other apps that use the saved connections. Keep in sync with
 * sshPasswordSecretId in terminal-app.worker.ts.
 */
export function sshPasswordSecretId(connectionId: string): string {
  return `terminal.password.${connectionId}`;
}
