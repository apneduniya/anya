/**
 * `qrcode-terminal` ships no bundled types and no `@types/qrcode-terminal`
 * dependency was added for one function's signature — see this file's own
 * caller (`index.ts`'s `client.on("qr", ...)` handler) for why this package
 * was added at all: `client.ts` deliberately sets `qrTerminal: false` to keep
 * zaileys' own built-in printer from bypassing this codebase's logging, on
 * the assumption "our own event listeners already give full operator
 * visibility" — true for pairing-code (logged in full), but the `qr` handler
 * only ever logged "QR ready," never the scannable code itself. This closes
 * that real gap.
 */
declare module "qrcode-terminal" {
  interface GenerateOptions {
    readonly small?: boolean;
  }

  export function generate(
    input: string,
    opts: GenerateOptions,
    callback: (output: string) => void,
  ): void;
}
