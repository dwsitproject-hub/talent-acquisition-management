import axios from 'axios'

// Dynamically determine API URL based on current hostname
// This allows the app to work with both localhost and public IP addresses
export function getApiBaseUrl(): string {
  // If NEXT_PUBLIC_API_URL is explicitly set, use it
  if (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL
  }
  
  // In browser, use the same hostname as the frontend but with port 4000
  if (typeof window !== 'undefined') {
    const hostname = window.location.hostname
    const protocol = window.location.protocol
    // Use port 4000 for the API
    return `${protocol}//${hostname}:4000/api`
  }
  
  // Fallback for server-side rendering
  return 'http://localhost:4000/api'
}

/**
 * Origin for uploaded files such as `/uploads/fptk/...` (no `/api` suffix).
 *
 * In the browser this is always the current page origin so downloads stay
 * same-origin (browser → this frontend → backend → Synology). The frontend
 * `/uploads` route proxies to UPLOADS_PROXY_TARGET on the server side.
 *
 * NEXT_PUBLIC_FILE_BASE_URL is an optional override and should stay unset
 * unless you intentionally want the browser to call another host.
 */
export function getPublicFileBaseUrl(): string {
  const fileBase =
    typeof process !== 'undefined' ? process.env?.NEXT_PUBLIC_FILE_BASE_URL : undefined
  if (fileBase) {
    return fileBase.replace(/\/+$/, '')
  }
  if (typeof window !== 'undefined') {
    return window.location.origin
  }
  const apiBase = getApiBaseUrl().replace(/\/api\/?$/i, '').replace(/\/+$/, '')
  try {
    return new URL(apiBase).origin
  } catch {
    return apiBase
  }
}

/** Use the original upload name from Content-Disposition when the server sends it. */
export function filenameFromContentDisposition(header?: string | null): string | null {
  if (!header) return null
  const utf = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header)
  if (utf?.[1]) {
    try {
      return decodeURIComponent(utf[1].trim().replace(/^"(.*)"$/, '$1'))
    } catch {
      // keep looking at the ASCII filename=
    }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"])*)"/i.exec(header)
  if (quoted?.[1]) return quoted[1].replace(/\\"/g, '"')
  const bare = /filename\s*=\s*([^;]+)/i.exec(header)
  return bare?.[1]?.trim().replace(/^"(.*)"$/, '$1') || null
}

export function resolveDownloadFileName(
  file: { name?: string },
  response?: Response
): string {
  return filenameFromContentDisposition(response?.headers.get('content-disposition'))
    || file.name
    || 'download'
}

/** Point stored document URLs at the origin that actually serves /uploads. */
export function resolvePublicUploadUrl(url: string): string {
  if (!url) return url
  try {
    const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost')
    if (!parsed.pathname.startsWith('/uploads/')) {
      if (typeof window !== 'undefined' && window.location.protocol === 'https:' && url.startsWith('http://')) {
        return `https://${url.slice('http://'.length)}`
      }
      return url
    }
    let href = `${getPublicFileBaseUrl().replace(/\/+$/, '')}${parsed.pathname}${parsed.search}`
    if (typeof window !== 'undefined' && window.location.protocol === 'https:' && href.startsWith('http://')) {
      href = `https://${href.slice('http://'.length)}`
    }
    return href
  } catch {
    return url
  }
}

function readAuthToken(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return localStorage.getItem('authToken')
  } catch {
    return null
  }
}

/** Fetch a stored file with the staff access token. Pass download to force attachment. */
export async function fetchAuthorizedUpload(url: string, options?: { download?: boolean }): Promise<Response> {
  const resolved = resolvePublicUploadUrl(url)
  let target = resolved
  if (options?.download) {
    try {
      const parsed = new URL(resolved, typeof window !== 'undefined' ? window.location.origin : 'http://localhost')
      parsed.searchParams.set('download', '1')
      target = parsed.toString()
    } catch {
      target = resolved.includes('?') ? `${resolved}&download=1` : `${resolved}?download=1`
    }
  }

  const send = (token: string | null) => fetch(target, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'include',
  })

  const firstToken = readAuthToken()
  const response = await send(firstToken)
  if (response.status !== 401 || typeof window === 'undefined') {
    return response
  }

  const refreshed = await refreshAccessToken()
  if (!refreshed) return response
  return send(refreshed)
}

/** Full browser URL for starting DWS Hub OIDC login (not under axios base path quirks). */
export function getOidcLoginUrl(): string {
  const base = getApiBaseUrl().replace(/\/+$/, '')
  // base is typically http://host:4000/api
  return `${base}/auth/oidc/login`
}

/** Forward Hub callbacks that landed on the Next.js origin to the API callback. */
export function getOidcCallbackUrl(search: string): string {
  const base = getApiBaseUrl().replace(/\/+$/, '')
  const qs = !search ? '' : search.startsWith('?') ? search : `?${search}`
  return `${base}/auth/oidc/callback${qs}`
}

export async function fetchOidcEnabled(): Promise<boolean> {
  try {
    const res = await api.get('/auth/oidc/status', { timeout: 5000 })
    return Boolean(res.data?.data?.enabled)
  } catch {
    return false
  }
}

// Create axios instance with dynamic baseURL
// We'll set the baseURL dynamically on each request to ensure it's always current
export const api = axios.create({
  timeout: 10000,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Set baseURL dynamically
api.defaults.baseURL = getApiBaseUrl()

// Interceptor to ensure baseURL is always current (in case of navigation)
// Only override if NEXT_PUBLIC_API_URL is not explicitly set
api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    // If NEXT_PUBLIC_API_URL is set, use it (don't override)
    if (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_API_URL) {
      config.baseURL = process.env.NEXT_PUBLIC_API_URL
    } else {
      // Fallback: use same hostname with port 4000
      const hostname = window.location.hostname
      const protocol = window.location.protocol
      config.baseURL = `${protocol}//${hostname}:4000/api`
    }
  }
  return config
})

// Request interceptor to add auth token
api.interceptors.request.use(
  (config) => {
    try {
      // Only access localStorage if in browser environment
      if (typeof window !== 'undefined') {
        const token = localStorage.getItem('authToken')
        if (token) {
          config.headers.Authorization = `Bearer ${token}`
        }
      }
    } catch (error) {
      // If localStorage is not available (e.g., during logout or SSR), skip adding token
      console.warn('Could not access localStorage for auth token:', error)
    }
    return config
  },
  (error) => {
    return Promise.reject(error)
  }
)

function getStoredRefreshToken(): string | null {
  try {
    const value = localStorage.getItem('refreshToken')
    if (!value || value === 'undefined' || value === 'null') {
      return null
    }
    return value
  } catch {
    return null
  }
}

/** Routes where a 401 must not hard-redirect to /login (SSO handoff / OIDC bridge). */
export function isSsoAuthFlowPath(pathname?: string): boolean {
  const path =
    pathname ??
    (typeof window !== 'undefined' ? window.location.pathname : '')
  return (
    path === '/login' ||
    path === '/login/sso' ||
    path.startsWith('/auth/oidc')
  )
}

function clearAuthAndRedirect() {
  const onSsoFlow =
    typeof window !== 'undefined' && isSsoAuthFlowPath(window.location.pathname)

  if (!onSsoFlow) {
    try {
      localStorage.removeItem('authToken')
      localStorage.removeItem('refreshToken')
    } catch (e) {
      console.warn('Could not clear auth tokens during auth failure:', e)
    }
  }

  if (typeof window !== 'undefined' && !isSsoAuthFlowPath(window.location.pathname)) {
    window.location.href = '/login'
  }
}

function isAuthRefreshRequest(config: { url?: string } | undefined): boolean {
  const url = config?.url || ''
  return url.includes('/auth/refresh')
}

function isAuthLoginRequest(config: { url?: string } | undefined): boolean {
  const url = config?.url || ''
  return url.includes('/auth/login')
}

function isAuthOidcCompleteRequest(config: { url?: string } | undefined): boolean {
  const url = config?.url || ''
  return url.includes('/auth/oidc/complete')
}

let refreshPromise: Promise<string | null> | null = null

async function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) {
    return refreshPromise
  }

  refreshPromise = (async () => {
    const refreshToken = getStoredRefreshToken()
    const refreshRes = await api.post('/auth/refresh', refreshToken ? { refreshToken } : {})
    const payload = refreshRes?.data?.data
    const newAccessToken = payload?.accessToken
    const newRefreshToken = payload?.refreshToken

    if (!newAccessToken) {
      return null
    }

    try {
      localStorage.setItem('authToken', newAccessToken)
      if (newRefreshToken) {
        localStorage.setItem('refreshToken', newRefreshToken)
      }
    } catch (e) {
      console.warn('Could not persist refreshed tokens:', e)
    }

    return newAccessToken
  })()
    .catch(() => null)
    .finally(() => {
      refreshPromise = null
    })

  return refreshPromise
}

// Response interceptor to handle errors
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error.response?.status
    const originalRequest = error.config

    if (!originalRequest || typeof window === 'undefined' || status !== 401) {
      return Promise.reject(error)
    }

    if (isAuthOidcCompleteRequest(originalRequest)) {
      return Promise.reject(error)
    }

    // Never retry refresh/login themselves — that causes an infinite refresh loop.
    if (isAuthRefreshRequest(originalRequest) || isAuthLoginRequest(originalRequest)) {
      clearAuthAndRedirect()
      return Promise.reject(error)
    }

    // Already retried once after refresh; force logout instead of looping.
    if ((originalRequest as { __isRetryRequest?: boolean }).__isRetryRequest) {
      clearAuthAndRedirect()
      return Promise.reject(error)
    }

    ;(originalRequest as { __isRetryRequest?: boolean }).__isRetryRequest = true

    const newAccessToken = await refreshAccessToken()
    if (newAccessToken) {
      originalRequest.headers = originalRequest.headers || {}
      originalRequest.headers.Authorization = `Bearer ${newAccessToken}`
      return api.request(originalRequest)
    }

    clearAuthAndRedirect()
    return Promise.reject(error)
  }
)

export default api

// Admin Users APIs
export const AdminUsersAPI = {
  async list(search?: string, role?: string, area?: string, division?: string) {
    const res = await api.get('/admin/users', { params: { search, role, area, division } })
    return res.data.data
  },
  async create(payload: any) {
    const res = await api.post('/admin/users', payload)
    return res.data.data
  },
  async update(id: string, payload: any) {
    const res = await api.put(`/admin/users/${id}`, payload)
    return res.data.data
  },
  async setStatus(id: string, isActive: boolean) {
    const res = await api.patch(`/admin/users/${id}/status`, { isActive })
    return res.data.data
  },
  async resetPassword(id: string, newPassword: string) {
    const res = await api.post(`/admin/users/${id}/reset-password`, { newPassword })
    return res.data
  },
  async downloadTemplate(format: 'csv' | 'xlsx' = 'xlsx') {
    const res = await api.get('/admin/users/bulk-template', {
      params: { format },
      responseType: 'blob',
    })
    return res.data as Blob
  },
  async bulkUpload(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    const res = await api.post('/admin/users/bulk-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return res.data
  },
}

// Menu Access Management APIs
export const MenuAccessAPI = {
  async get() {
    const res = await api.get('/admin/menu-access')
    return res.data.data
  },
  async update(menuAccess: Record<string, any>) {
    const res = await api.put('/admin/menu-access', { menuAccess })
    return res.data
  },
}

export interface AuditLogEntry {
  id: string
  userId?: string | null
  requestId?: string | null
  action: string
  entity: string
  entityId?: string | null
  oldValues?: Record<string, unknown> | null
  newValues?: Record<string, unknown> | null
  ipAddress?: string | null
  userAgent?: string | null
  createdAt: string
  user?: {
    id: string
    email: string
    firstName: string
    lastName: string
    role: string
  } | null
}

export const AuditLogAPI = {
  async list(params?: {
    page?: number
    limit?: number
    action?: string
    entity?: string
    entityId?: string
    userId?: string
    from?: string
    to?: string
    search?: string
  }) {
    const res = await api.get('/admin/audit-logs', { params })
    return res.data.data as {
      items: AuditLogEntry[]
      pagination: { page: number; limit: number; total: number; totalPages: number }
    }
  },
  async getById(id: string) {
    const res = await api.get(`/admin/audit-logs/${id}`)
    return res.data.data as AuditLogEntry
  },
}

// Master Division APIs
export const MasterDivisionAPI = {
  async getAll(search?: string, divisionName?: string) {
    const res = await api.get('/masters/divisions', { params: { search, divisionName } })
    return res.data.data
  },
  async getById(id: string) {
    const res = await api.get(`/masters/divisions/${id}`)
    return res.data.data
  },
  async create(payload: any) {
    const res = await api.post('/masters/divisions', payload)
    return res.data.data
  },
  async update(id: string, payload: any) {
    const res = await api.put(`/masters/divisions/${id}`, payload)
    return res.data.data
  },
  async delete(id: string) {
    await api.delete(`/masters/divisions/${id}`)
  },
  async downloadTemplate(format: 'csv' | 'xlsx' = 'csv') {
    const res = await api.get('/masters/divisions/bulk-template', {
      params: { format },
      responseType: 'blob',
    })
    return res.data as Blob
  },
  async bulkUpload(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    const res = await api.post('/masters/divisions/bulk-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return res.data
  },
}

// Master Office Location APIs
export const MasterOfficeLocationAPI = {
  async getAll(search?: string, pt?: string, area?: string) {
    const res = await api.get('/masters/office-locations', { params: { search, pt, area } })
    return res.data.data
  },
  async getById(id: string) {
    const res = await api.get(`/masters/office-locations/${id}`)
    return res.data.data
  },
  async create(payload: any) {
    const res = await api.post('/masters/office-locations', payload)
    return res.data.data
  },
  async update(id: string, payload: any) {
    const res = await api.put(`/masters/office-locations/${id}`, payload)
    return res.data.data
  },
  async delete(id: string) {
    await api.delete(`/masters/office-locations/${id}`)
  },
  async downloadTemplate(format: 'csv' | 'xlsx' = 'csv') {
    const res = await api.get('/masters/office-locations/bulk-template', {
      params: { format },
      responseType: 'blob',
    })
    return res.data as Blob
  },
  async bulkUpload(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    const res = await api.post('/masters/office-locations/bulk-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return res.data
  },
}

// FPTK APIs
export const FPTKAPI = {
  async getAll(
    filters?: {
      status?: string
      department?: string
      search?: string
      currentStatus?: string
      pt?: string
      area?: string
      areaDetail?: string
      grade?: string
      additionalOrReplacement?: string
      lastStage?: string
    },
    pagination?: { page?: number; limit?: number }
  ) {
    const res = await api.get('/fptk', { params: { ...filters, ...pagination } })
    return res.data
  },
  async getGradeOptions() {
    const res = await api.get('/fptk/grade-options')
    return (res.data.data || []) as string[]
  },
  async getPositionOptions(
    filters?: {
      search?: string
      department?: string
      pt?: string
      area?: string
      areaDetail?: string
    },
    pagination?: { page?: number; limit?: number }
  ) {
    const res = await api.get('/fptk/position-options', { params: { ...filters, ...pagination } })
    return res.data
  },
  async getCountsByCurrentStatus(
    params?: {
      search?: string
      pt?: string
      area?: string
      areaDetail?: string
      grade?: string
      additionalOrReplacement?: string
      lastStage?: string
    }
  ) {
    const q: Record<string, string> = {}
    if (params?.grade) q.grade = params.grade
    if (params?.additionalOrReplacement) q.additionalOrReplacement = params.additionalOrReplacement
    if (params?.lastStage) q.lastStage = params.lastStage
    if (params?.search) q.search = params.search
    if (params?.pt) q.pt = params.pt
    if (params?.area) q.area = params.area
    if (params?.areaDetail) q.areaDetail = params.areaDetail
    const res = await api.get('/fptk/counts-by-current-status', {
      params: Object.keys(q).length ? q : {},
    })
    return res.data.data as Record<string, number>
  },
  async getReportRawData() {
    const res = await api.get('/fptk/report/raw-data')
    return res.data.data as any[]
  },
  async getSummaryByPosition() {
    const res = await api.get('/fptk/summary-by-position')
    return res.data.data
  },
  async getById(id: string) {
    const res = await api.get(`/fptk/${id}`)
    return res.data.data
  },
  async getCandidatePipeline(id: string) {
    const res = await api.get(`/fptk/${id}/candidate-pipeline`)
    return res.data.data
  },
  async create(payload: any) {
    // If there's a file, send as FormData, otherwise send as JSON
    if (payload.fptkFile && payload.fptkFile instanceof File) {
      const formData = new FormData()
      Object.keys(payload).forEach(key => {
        if (key === 'fptkFile') {
          formData.append('fptkFile', payload.fptkFile)
        } else if (key === 'requiredSkills' && Array.isArray(payload[key])) {
          // Handle arrays properly
          payload[key].forEach((item: any) => formData.append('requiredSkills[]', item))
        } else if (key === 'appliedCandidates' && Array.isArray(payload[key])) {
          // Handle applied candidates array
          formData.append('appliedCandidates', JSON.stringify(payload[key]))
        } else if (payload[key] !== null && payload[key] !== undefined) {
          if (typeof payload[key] === 'object' && !Array.isArray(payload[key])) {
            formData.append(key, JSON.stringify(payload[key]))
          } else {
            formData.append(key, payload[key])
          }
        }
      })
      const res = await api.post('/fptk', formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      })
      return res.data.data
    } else {
      const res = await api.post('/fptk', payload)
      return res.data.data
    }
  },
  async update(id: string, payload: any) {
    // If there's a file, send as FormData, otherwise send as JSON
    if (payload.fptkFile && payload.fptkFile instanceof File) {
      const formData = new FormData()
      Object.keys(payload).forEach(key => {
        if (key === 'fptkFile') {
          formData.append('fptkFile', payload.fptkFile)
        } else if (key === 'requiredSkills' && Array.isArray(payload[key])) {
          payload[key].forEach((item: any) => formData.append('requiredSkills[]', item))
        } else if (key === 'appliedCandidates' && Array.isArray(payload[key])) {
          formData.append('appliedCandidates', JSON.stringify(payload[key]))
        } else if (payload[key] !== null && payload[key] !== undefined) {
          if (typeof payload[key] === 'object' && !Array.isArray(payload[key])) {
            formData.append(key, JSON.stringify(payload[key]))
          } else {
            formData.append(key, payload[key])
          }
        }
      })
      const res = await api.put(`/fptk/${id}`, formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      })
      return res.data.data
    } else {
      const res = await api.put(`/fptk/${id}`, payload)
      return res.data.data
    }
  },
  async updateAppliedCandidates(id: string, payload: { appliedCandidates: any[] }) {
    const res = await api.put(`/fptk/${id}/applied-candidates`, payload)
    return res.data.data
  },
  async publish(id: string) {
    const res = await api.post(`/fptk/${id}/publish`)
    return res.data.data
  },
  async unpublish(id: string) {
    const res = await api.post(`/fptk/${id}/unpublish`)
    return res.data.data
  },
  async delete(id: string) {
    const res = await api.delete(`/fptk/${id}`)
    return res.data.data
  },
  async deleteBulk(ids: string[]) {
    const res = await api.post('/fptk/bulk-delete', { ids })
    return res.data.data
  },
}

// Candidates APIs
export const CandidatesAPI = {
  async getAll(
    filters?: {
      search?: string
      skills?: string[]
      minScore?: number
      sortBy?: 'name' | string
      /** When set, lock flags are relative to applying on this FPTK. */
      forFptkId?: string
      /** Omit candidates with HIRED or ONBOARDING applications. */
      excludeHired?: boolean
    },
    pagination?: { page?: number; limit?: number }
  ) {
    const params: any = { ...pagination }
    if (filters?.search) params.search = filters.search
    if (filters?.skills) params.skills = filters.skills.join(',')
    if (filters?.minScore) params.minScore = filters.minScore
    if (filters?.sortBy) params.sortBy = filters.sortBy
    if (filters?.forFptkId) params.forFptkId = filters.forFptkId
    if (filters?.excludeHired) params.excludeHired = 'true'
    const res = await api.get('/candidates', { params })
    // API returns { success: true, data: [...], pagination: {...} }
    // Return the full response so frontend can access .data and .pagination
    return res.data
  },
  async create(payload: any) {
    console.log('CandidatesAPI.create called with:', payload)
    try {
      const res = await api.post('/candidates', payload)
      console.log('CandidatesAPI.create response:', res.data)
      return res.data
    } catch (error: any) {
      console.error('CandidatesAPI.create error:', error)
      console.error('Error response:', error.response?.data)
      throw error
    }
  },
  async downloadTemplate(format: 'csv' | 'xlsx' = 'csv') {
    const res = await api.get('/candidates/bulk-template', {
      params: { format },
      responseType: 'blob',
    })
    return res.data as Blob
  },
  async bulkUpload(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    const res = await api.post('/candidates/bulk-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return res.data
  },
  async update(id: string, payload: any) {
    console.log('CandidatesAPI.update called with:', id, payload)
    const res = await api.put(`/candidates/${id}`, payload)
    return res.data
  },
  async delete(id: string) {
    const res = await api.delete(`/candidates/${id}`)
    return res.data
  },
  async getById(id: string) {
    const res = await api.get(`/candidates/${id}`)
    return res.data.data
  },
  async uploadDocument(id: string, file: File, type: string = 'RESUME') {
    const formData = new FormData()
    formData.append('file', file)
    if (type) {
      formData.append('type', type)
    }

    const res = await api.post(`/candidates/${id}/documents`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    })

    return res.data
  },
  async createFormLink(id: string, options?: { expiresInDays?: number }) {
    const res = await api.post(`/candidates/${id}/form-link`, options || {})
    return res.data
  },
  async getMe() {
    const res = await api.get('/candidates/me')
    return res.data.data
  },
  async updateMe(payload: any) {
    const res = await api.put('/candidates/me', payload)
    return res.data.data
  },
}

// Applications APIs
export const ApplicationsAPI = {
  async getAll(
    filters?: { status?: string; fptkId?: string; candidateId?: string; department?: string; search?: string },
    pagination?: { page?: number; limit?: number }
  ) {
    const params: any = { ...pagination }
    if (filters?.status) params.status = filters.status
    if (filters?.fptkId) params.fptkId = filters.fptkId
    if (filters?.candidateId) params.candidateId = filters.candidateId
    if (filters?.department) params.department = filters.department
    if (filters?.search) params.search = filters.search
    const res = await api.get('/applications', { params })
    return res.data
  },
  async getById(id: string) {
    const res = await api.get(`/applications/${id}`)
    return res.data.data
  },
  async updateStatus(
    id: string,
    payload: { status: string; reason?: string; blacklisted?: boolean; blacklistReason?: string }
  ) {
    const res = await api.put(`/applications/${id}/status`, payload)
    return res.data.data
  },
}

// Dashboard APIs
export const DashboardAPI = {
  async getStats(params?: {
    priority?: string
    positionStatus?: string
    area?: string
    areaDetails?: string
    periodStart?: string
    periodEnd?: string
    previousStart?: string
    previousEnd?: string
  }) {
    const res = await api.get('/dashboard/stats', { params })
    return res.data.data
  },
  async getDetails(params?: {
    priority?: string
    positionStatus?: string
    area?: string
    areaDetails?: string
    periodStart?: string
    periodEnd?: string
    previousStart?: string
    previousEnd?: string
    detail?: string
    areaDetail?: string
    slaBucket?: string
    usePeriod?: string | boolean
  }) {
    const res = await api.get('/dashboard/details', { params })
    return res.data.data as { items: Array<Record<string, unknown>> }
  },
}