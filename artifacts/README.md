# Contract artifact

`orbit_guard.wasm.b64` is the base64 encoding of the optimized OrbitGuard Soroban WASM used by the demo, included so the project runs without a Rust/Stellar CLI install.

- Decoded size: 12,479 bytes
- Decoded SHA-256: `eaffc8ca6e8341f177a61fe5d64dae03e552d07ac44edec97ea520b780d43d55`
- Source: `contracts/orbit-guard/src/lib.rs`
- Toolchain: Stellar CLI 30.0.1, `soroban-sdk` 30.0.0

Verify locally:

```sh
base64 -d orbit_guard.wasm.b64 | sha256sum
```
