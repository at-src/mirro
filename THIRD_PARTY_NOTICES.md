# Third-party software in Mirro

Mirro’s own license covers its original code. The libraries, fonts, icons and services below keep their upstream terms.

## Browser distribution

[Browser notices and license texts](web/public/THIRD-PARTY-NOTICES.txt) accompany the built frontend at `/THIRD-PARTY-NOTICES.txt`. Keep this file with the site when copying `web/dist`. It includes the versions in the browser bundle, copyright notices and license texts. Several packages share the same [MIT terms](https://opensource.org/license/mit).

| Component | Terms and attribution |
| --- | --- |
| Inter variable font from Fontsource | Copyright 2016 The Inter Project Authors. The bundled font files use the [SIL Open Font License 1.1](https://openfontlicense.org/open-font-license-official-text/). |
| Lucide React | The [Lucide license](https://lucide.dev/license/) includes ISC terms for Lucide and MIT terms for the Feather icons by Cole Bemis. |
| React, TanStack Query, Konva, Yjs and browser adapters | MIT. The notices include the contributors to the runtime libraries and build helpers. |
| jsPDF and its export dependencies | jsPDF publishes its package under MIT. The notices retain the additional credits supplied in its distribution, including Adobe font metrics and the zlib credits in pako. DOMPurify is used under its [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) option. |

When updating [frontend dependencies](web/package-lock.json), compare the modules in the Vite output with the notices. Check the license headers inside bundled distributions as well as their top-level license files.

## Server and deployment

The server images install packages at build time. Keep the license files in `node_modules` and Python package metadata when redistributing images.

- The [realtime lockfile](realtime/package-lock.json) lists the Node packages. These include Yjs, ws, pg, ioredis and Zod. Runtime dependencies use MIT, ISC and Apache 2.0 terms. The pg-types and pgpass packages include their MIT notices in their READMEs.
- The [Python runtime pins](api/requirements-runtime.txt) cover the API and worker. FastAPI, SQLAlchemy and the Redis client use MIT. Uvicorn and HTTPX use BSD terms. Asyncpg and python-multipart use Apache 2.0. The certificate authority bundle in [certifi](https://pypi.org/project/certifi/2026.11.20/#files) carries its own [MPL 2.0](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) notice. Greenlet and typing_extensions include Python Software Foundation terms.
- [Compose](compose.yaml) pulls PostgreSQL and Redis separately. Check the [Redis server terms](https://redis.io/legal/licenses/) for the exact image version. The `redis:7-alpine` tag can move. Redis 7.4 uses RSALv2 or SSPLv1, while 7.2 uses BSD 3-Clause. The Python and Node client licenses apply only to the clients.
- DeepSeek and PascalAI are external API providers. This repository includes no model weights.
