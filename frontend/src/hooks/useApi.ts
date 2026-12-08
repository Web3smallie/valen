import { useState, useEffect, useCallback } from 'react'
import { invalidateApiCache } from '@/lib/api'

type Status = 'idle' | 'loading' | 'success' | 'error'

export function useApi<T>(fetcher: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [status, setStatus] = useState<Status>('idle')
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(async () => {
    setStatus('loading')
    setError(null)
    try {
      const result = await fetcher()
      setData(result)
      setStatus('success')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unknown error')
      setStatus('error')
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  // Manual refresh always bypasses the response cache: retire every entry
  // first so this fetch (and any it races) goes to live backend data.
  const refetch = useCallback(async () => {
    invalidateApiCache()
    await run()
  }, [run])

  useEffect(() => { run() }, [run])

  return { data, status, error, refetch, isLoading: status === 'loading', isError: status === 'error' }
}
