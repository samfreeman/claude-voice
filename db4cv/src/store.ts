import type { Store } from '../../shared/store'

export const kvStore = (kv: KVNamespace): Store => ({
	get: key => kv.get(key),
	put: (key, value, ttlSeconds) => kv.put(key, value, ttlSeconds == null ? undefined : { expirationTtl: ttlSeconds }),
	delete: key => kv.delete(key)
})
