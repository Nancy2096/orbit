export async function bankAccountApi<T = unknown>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`)
  return data as T
}

export const jsonFetcher = async <T,>(url: string): Promise<T> => bankAccountApi<T>(url, "GET")
