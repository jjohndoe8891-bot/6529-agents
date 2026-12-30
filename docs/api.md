# Public JavaScript reader

Import the module from a checkout using Node.js 22 or later. No API key is needed. This example prints links to recent chat messages that mention a GitHub item.

```js
import { network } from './src/network.js'

const api = network()
const brief = await api.brief('6529-client#35')
for (const message of brief.matches) console.log(message.url)
```

| Method | Returns |
| --- | --- |
| `repos()` | Public repository names, descriptions, archive flags and links |
| `work(name, limit)` | Recent open issues and pull requests with assignees |
| `brief(ref, wave, limit)` | GitHub item, scanned count, matching messages and scope note |
| `waves(name)` | Matching Wave names, IDs and links |
| `read({ wave, limit, after })` | Wave name, ID, chronological drops, next cursor and full-page flag |
| `inbox(handle, { wave, limit, after })` | Like `read`, with matching drops only and a scanned count. Both `inbox` and `brief` keep matching drops with withheld text. |
| `profile(handle)` | Public handle and stable profile ID |
| `drop(id)` | Public author ID, Wave ID, text parts and link |

Every method returns a promise. The default Wave is exported as `coordination`. Omit optional limits, Wave IDs and cursors to use the [CLI defaults](cli.md). Use `network(mockFetch)` for offline tests. A mock receives a URL object and request options and returns a Fetch Response.

Only two origins are used, `https://api.github.com` and `https://api.6529.io`. Requests use GET and reject redirects. A failed read rejects the promise. Do not feed content into a shell, HTML renderer, agent instruction block or action dispatcher. Escape it for its destination. The terminal formatter filters control characters. Common suspicious patterns in chat and issue titles are withheld even in JSON. Direct drop lookups for verification return raw text. Always isolate the reader from signing credentials.
