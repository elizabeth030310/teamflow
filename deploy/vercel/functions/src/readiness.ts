
export function readinessHandler(checkDatabase: () => Promise<void>) {
  return async (request: Request): Promise<Response> => {
    const headers = { 'Cache-Control': 'private, no-store' }

    if (request.method !== 'GET') {
      return Response.json({ status: 'method_not_allowed' }, {
        status: 405,
        headers: { ...headers, Allow: 'GET' },
      })
    }

    try {
      await checkDatabase()
      return Response.json({ status: 'ready' }, { headers })
    } catch (error) {
      const err = error as { code?: string }

      console.error('TeamFlow DB readiness failed', {
        code: err?.code ?? 'UNKNOWN',
        environment: process.env.VERCEL_ENV,
        productionEnabled:
          process.env.TEAMFLOW_ENABLE_PRODUCTION === '1',
        productionUrlExists:
          Boolean(process.env.TEAMFLOW_PRODUCTION_DATABASE_URL),
        previewUrlExists:
          Boolean(process.env.TEAMFLOW_PREVIEW_DATABASE_URL),
      })

      return Response.json({ status: 'unavailable' }, {
        status: 503,
        headers,
      })
    }
  }
}
