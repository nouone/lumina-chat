// import { Readability } from '@mozilla/readability'
// import { parseHTML } from 'linkedom'
// import { fetch } from 'ofetch'
// import { sliceTextWithEllipsis } from './util'

// // linkedom only works in Node.js, and fetching other URLs from the page easily hits CORS issues

// export async function readability(url: string, options: { maxLength?: number } = {}) {
//     const userAgents = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36`
//     const documentString = await fetch(url, {
//         headers: {
//             'User-Agent': userAgents,
//         },
//     }).then((res) => res.text())
//     const { document } = parseHTML(documentString)
//     const reader = new Readability(document, {})
//     const title = document.querySelector('title')?.textContent || undefined
//     const result = reader.parse()

//     const ret = {
//         title,
//         text: (result?.textContent || '').trim(),
//     }
//     if (options.maxLength) {
//         ret.text = sliceTextWithEllipsis(ret.text, options.maxLength)
//     }
//     return ret
// }
