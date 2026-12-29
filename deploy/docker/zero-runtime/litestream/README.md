# Litestream dependency builds

The Dockerfile rebuilds the exact sources shipped by Zero 1.11.1:

- Legacy: Rocicorp `v0.3.13-zero.11`, commit `f82952e1b377d94199b0979081a5679dad1e0f3d`.
- V5: Rocicorp `v0.5.18-zero.16`, commit `f4438c26c2d800fa7f2b952ab7b0e11232c194a9`.

Archive checksums and the Go 1.27.5 toolchain are pinned in the Dockerfile. Each directory contains
replacement Go module manifests and checksums, generated from that source with:

```sh
go get golang.org/x/crypto@v0.60.0 google.golang.org/grpc@v1.83.2
# Legacy only:
go get filippo.io/age@v1.2.1
# Both variants:
go get golang.org/x/net@v0.64.0 github.com/go-jose/go-jose/v4@v4.1.6
go get go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 \
  go.opentelemetry.io/otel/metric@v1.47.0 go.opentelemetry.io/otel/sdk@v1.47.0 \
  go.opentelemetry.io/otel/sdk/metric@v1.47.0
go get github.com/mattn/go-shellwords@v1.0.18 github.com/mattn/go-sqlite3@v1.14.55 \
  github.com/pierrec/lz4/v4@v4.2.0 github.com/pkg/sftp@v1.13.13
# V5 only:
go get github.com/klauspost/compress@v1.20.2 github.com/mattn/go-isatty@v0.0.24 \
  golang.org/x/crypto/x509roots/fallback@v0.0.0-20261222204925-9fdfd382df7f
go mod edit -toolchain=none
go mod tidy
```

The remaining module upgrades follow those packages' minimum requirements. Builds
use `-mod=readonly`; no upstream application source is patched. The `-ditero.3`
version suffix identifies the dependency rebuild. Keep both binaries: the legacy
fork supplies Zero's watermark integration and V5 restores the newer LTX format.

The V5 configuration ships beside the legacy configuration; Zero 1.11 selects
V5 by default. Existing legacy backups remain readable by the V5 restore path.

Run `tests/container/zero.sh` after changes. Its backup check verifies database
contents and integrity across legacy-to-legacy, legacy-to-V5, and V5-to-V5 restores,
including writes made after the initial backup. Scan the resulting
`ditero-zero-smoke` image without ignoring vulnerabilities before publishing.

Trivy also reports GO-2026-5932 for `golang.org/x/crypto` at module level.
That advisory covers the abandoned `openpgp` package; neither binary imports it.
Verify this with `go list -deps ./cmd/litestream` in each source tree. Keep the
finding visible rather than adding a module-wide scanner exception.
