# Container Hardening Plan

## Scope

This plan covers the Dockerfile, Docker Compose deployment, and rootless Podman compatibility. No changes are made by this document.

## Priority 1: Remove unsafe defaults and exposure

1. FIXED: Replace the first-run `server.proxy_api_key: pwd` default in `src/config-loader.ts`.
   - Generate a cryptographically random key on first startup, or require a user-provided secret and fail closed when the service is exposed beyond loopback.
   - Never document or ship a known shared credential.

2. FIXED: Bind the OAuth callback port to loopback in `docker-compose.yml`.
   - Change `1455:1455` to `127.0.0.1:1455:1455`.
   - The registered OAuth redirect URI is `http://localhost:1455/auth/callback`; it does not need LAN exposure.

3. FIXED: Keep the main API on loopback by default.
   - Retain `127.0.0.1:${PORT:-8080}:8080`.
   - Require a strong non-default API key, TLS termination, and an explicit deployment choice before documenting or enabling LAN/public exposure.

4. FIXED: Keep the optional Ollama bridge loopback-only.
   - It has no authentication and forwards requests with the proxy key.
   - Do not publish port 11434 outside loopback.

## Priority 2: Reduce runtime privileges

1. FIXED: Add Compose security settings compatible with the application:
   - `security_opt: [no-new-privileges:true]`
   - `cap_drop: [ALL]`
   - A PID limit and CPU/memory limits appropriate for expected concurrent streams.

2. FIXED: Run as the unprivileged `node` user for the service lifetime.
   - The runtime image and application service both set the user to `node`.
   - A one-shot initialization service seeds and assigns the bind mounts before the application starts.

3. FIXED: Make the root filesystem read-only where practical.
   - Mount writable state only at `/app/data` and, if dashboard settings must be writable, `/app/config`.
   - Provide a writable `/tmp` `tmpfs` with `nosuid`, `nodev`, and `noexec` options.
   - The hardened image builds and starts an unprivileged command with the configured read-only filesystem.

4. FIXED: Remove build tools from the final image.
   - `build-essential` and `python3` are currently installed in the runtime stage for a possible `better-sqlite3` rebuild.
   - Build or prebuild the required native modules in a builder stage, then copy only production artifacts into the final image.

## Priority 3: Make image builds reproducible

1. FIXED: Pin the deployed GHCR image by immutable digest, not `:latest`.
   - Use an explicit release tag for readability plus a digest for immutability.

2. FIXED: Pin Dockerfile base images by digest.
   - Pin both `rust:1-slim` and `node:20-slim`.
   - Establish a scheduled process for updating pinned digests after vulnerability review.

3. FIXED: Avoid piping a remote NodeSource shell script into `bash` during builds.
   - Prefer the official Node builder image or verify a pinned repository key and package version explicitly.

4. FIXED: Keep dependency installation deterministic.
   - Preserve `npm ci` for locked dependencies.
   - Replace `npm install --no-save tsx` in the final stage with a lockfile-controlled runtime dependency or avoid needing `tsx` at runtime.

## Priority 4: Remediate dependency advisories

`npm audit --omit=dev` reported 8 production advisories (7 high, 1 moderate) during the review.

1. Upgrade `hono` and `@hono/node-server`.
2. Upgrade `js-yaml` to a version that fixes merge-key and `!!omap` denial-of-service issues.
3. Upgrade `undici` to at least a version that fixes the reported proxy/TLS, cache, WebSocket, and header issues.
4. Upgrade `ws` to a version that fixes fragment-based memory exhaustion.
5. Determine whether `electron-updater` belongs in the server image; exclude it from the server runtime if it is desktop-only.
6. Re-run production-only audit after lockfile updates and investigate any remaining direct runtime advisories.

## Priority 5: Constrain self-updates

1. Set `update.auto_update: false` by default for container deployments.
2. Treat container image rebuild/deployment as the update mechanism.
3. If fingerprint updates remain necessary, pin and verify downloaded artifacts and limit writes to the state volume.

## Podman Deployment Notes

1. Rootless Podman is compatible with the current port and bind-mount model.
2. The installed Podman 5.4.2 accepts `host.docker.internal:host-gateway`.
3. `podman compose` requires a Compose provider. It must be installed separately from Podman itself.
4. On SELinux-enforcing hosts, label bind mounts for the container:
   - `./data:/app/data:Z`
   - `./config:/app/config:Z`
5. Validate the hardened configuration with rootless Podman:
   - Build the image.
   - Start it with loopback-only ports.
   - Confirm `/health` succeeds.
   - Confirm the process runs as `node`.
   - Confirm the API, OAuth callback, state persistence, and optional Ollama bridge work with dropped capabilities and a read-only root filesystem.
