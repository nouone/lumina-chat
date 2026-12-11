export interface CacheItem<T> {
  value: T
  expireAt: number
}

// In-memory cache store
const memoryCache = new Map<string, CacheItem<any>>()

export async function cache<T>(
  key: string,
  getter: () => Promise<T>,
  options: {
    ttl: number // Cache expiry time in milliseconds
    refreshFallbackToCache?: boolean // Whether to keep using the expired cached value if fetching a new value on refresh fails
  }
): Promise<T> {
  let cache = memoryCache.get(key) as CacheItem<T> | undefined

  if (cache && cache.expireAt > Date.now()) {
    return cache.value
  }

  try {
    const newValue = await getter()
    cache = {
      value: newValue,
      expireAt: Date.now() + options.ttl,
    }
    memoryCache.set(key, cache)
    return newValue
  } catch (e) {
    if (options.refreshFallbackToCache && cache) {
      return cache.value
    }
    throw e
  }
}
