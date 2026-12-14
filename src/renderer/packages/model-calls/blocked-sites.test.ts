import { expect, it, vi } from 'vitest'
import { guardSiteFetch } from './blocked-sites'

it('checks the destination before transport and forbids following redirects', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
  const fetchPage = guardSiteFetch(transport)
  await expect(fetchPage('https://CHASE.com./login')).rejects.toThrow('Blocked by Lumina policy (blocked site)')
  expect(transport).not.toHaveBeenCalled()
  await expect(fetchPage('https://chase.com.example.org/', { redirect: 'follow' })).resolves.toBeInstanceOf(Response)
  expect(transport).toHaveBeenCalledWith('https://chase.com.example.org/', { redirect: 'error' })
})
