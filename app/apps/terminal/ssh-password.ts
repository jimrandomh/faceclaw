/**
 * Where the platform keystore (app/native/ssh) keeps an SSH connection's
 * password. Other apps that use the saved connections read it too.
 */
export function sshPasswordSecretId(connectionId: string): string {
  return `terminal.password.${connectionId}`;
}
