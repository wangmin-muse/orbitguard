# OrbitGuard development notes

- Contract source: `contracts/orbit-guard/src/lib.rs`; host tests: `contracts/orbit-guard/src/test.rs`.
- Build with `stellar contract build --package orbit-guard`. Do not substitute a direct `cargo build --target wasm32v1-none`; the Stellar CLI applies required flags and metadata.
- Test with `cargo test -p orbit-guard` and `npm test`.
- Demo entry point: `./run.sh` (Node.js 20+, Stellar testnet only).
- `artifacts/orbit_guard.wasm.b64` is the base64-encoded optimized WASM used by the demo when no local `target/` build exists. Regenerate it after contract changes and update the SHA-256 in `README.md`.
- Never commit `.local/`; it contains disposable testnet demo keys.
