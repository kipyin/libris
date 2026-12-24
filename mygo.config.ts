import { defineConfig } from "mygo-cli";

// Name, identifier and signing are placeholders. Fill in before shipping.
export default defineConfig({
  name: "Libris",
  identifier: "com.kipyin.libris",
  version: "0.1.0",
  frontendDist: "frontend",
  macos: {
    signingIdentity: "Developer ID Application: YOUR NAME (TEAMID)",
    notarize: { keychainProfile: "notary" },
  },
});
