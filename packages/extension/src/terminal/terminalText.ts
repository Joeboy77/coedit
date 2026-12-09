export const SHELL_ACCESS_CHOICE = 'Allow Shell Access';

export function shellAccessWarning(name: string): string {
  return `Let ${name} type into your shell? They can run any command on your computer as you: read and change any file your account can, install software and reach your network. Only allow someone you trust completely. You can take control back or close the terminal at any time.`;
}

export function terminalBanner(shell: string, computer: string, canType: boolean): string {
  const access = canType
    ? 'Lines you type run in that shell.'
    : 'You can watch; the host decides who may type.';
  return `CoEdit shared terminal: ${shell} on ${computer}. ${access} Full-screen programs are not supported.\n`;
}

export const CANNOT_TYPE_NOTICE =
  '\n[CoEdit: you cannot type in this terminal right now. Ask the host to allow you.]\n';

export function toTerminalText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}
