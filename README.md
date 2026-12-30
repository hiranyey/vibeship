# Vibeship

Self-hosted deploy portal for `*.hiranyey.dev`: image, compose and static projects, with a web UI, HTTP API and MCP endpoint.

See [SPEC.md](SPEC.md) for the design and [PRODUCTION.md](PRODUCTION.md) for running it on the server.

## Static sites

A static project is a folder of files that Caddy serves from disk. Upload it as a zip, tar or tar.gz:

- Small sites (under 1 MiB): MCP `upload_site` with every file.
- Larger bundles: MCP `deploy_site_from_url` with an https URL, or `POST /api/projects/<name>/releases/from-url` with `{ "url", "subdir?" }`.
- CI: POST the archive to the project's webhook.

The download is https-only by default (`STATIC_FETCH_ALLOW_HTTP` allows http), refuses private and loopback addresses, and uses the same release limits as a direct upload (50 MiB compressed, 200 MiB unpacked, 10,000 files).

## Updating the live server

Vibeship does not redeploy itself, and this repository has no GitHub Actions workflow. After a merge, update the VM by hand:

```sh
cd /opt/vibeship-src && git pull && VIBESHIP_HOST=vibeship.hiranyey.dev CLOUDFLARE_ONLY=1 scripts/bootstrap.sh
```
