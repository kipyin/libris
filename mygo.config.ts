import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  name: "Libris",
  identifier: "com.kipyin.libris",
  version: pkg.version,
  frontendDist: "frontend",
  updates: {
    publicKey: "TGXVEw4xJpmfcYB3ADllBnz5GJkXBg4jJtQtw6N2lVk=",
    github: "kipyin/libris",
  },
  macos: {
    signingIdentity: "Developer ID Application: YITIAN YIN (C2ST94AYSS)",
    notarize: {
      keychainProfile: "notary",
      keychain: process.env.NOTARY_KEYCHAIN,
    },
  },
  windows: process.env.WINDOWS_CERTIFICATE_FILE
    ? { certificate: process.env.WINDOWS_CERTIFICATE_FILE }
    : {},
});
