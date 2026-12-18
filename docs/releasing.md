# Releasing

Prepare both package versions and changelogs before publishing. The current
release candidate is 0.5.1. The packages publish independently.

```sh
node packages/typescript/scripts/release-prepare.mjs --version 0.5.1
python3 packages/python/scripts/release-prepare.py --version 0.5.1
```

Keep TypeScript's `CLIENT_VERSION` and Python's source-checkout version fallback
in `src/client.ts` and `src/systemoneprompts/client.py` aligned with their package
versions. Python's preparation script updates `uv.lock` with `uv --no-config lock`.
Use that same command for manual lock updates. Release checks and the locked
publish command ignore local resolver policies such as `exclude-newer`.

Update the TypeScript asset bundle generator version in `src/generate/generate.ts` and
the package version in `docs/SPEC.md`. Regenerate the example and all three
HTML specifications from the repository root.

```sh
(cd packages/typescript && sh scripts/run-quiet.sh "Generate examples" -- bun run examples:generate)
python3 tools/render-spec.py
```

Definition and example metadata versions are independent of package versions.

Run these commands from the repository root after authenticating with npm and
PyPI:

1. Run `make check`.
2. Run `make publish-typescript`.
3. Run `make publish-python`.

The TypeScript release check packs the npm tarball and smokes it from
fresh npm and bun installs under both Node and Bun. The packages publish
independently to npm and PyPI.

Application deployment artifacts must include generated modules and their
companion `.assets` directories. Source TOML/images and repository examples
are not required in published library distributions. Both release checks verify
generated image loaders in clean installed consumers after moving the module
and bundle together and removing source TOML/images. TypeScript deployments
must copy the bundle next to the compiled module. See [images and Box](vision.md).
