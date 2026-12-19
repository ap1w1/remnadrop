import { useQuery } from '@tanstack/react-query'

import { instance } from '@shared/api/axios'

export type QuotaPair = { nodeUuid: string; inboundUuid: string }
export type QuotaTemplate = {
    id: string
    name: string
    targets: QuotaPair[]
    assignedCount: number
}

export const quotaTemplatesUrl = '/api/node-quotas/templates'
export const quotaTemplatesKey = ['node-quotas', 'templates'] as const

export function useQuotaTemplates(enabled = true) {
    return useQuery({
        queryKey: quotaTemplatesKey,
        enabled,
        refetchOnWindowFocus: 'always',
        refetchInterval: 30000,
        queryFn: async () => {
            const { data } = await instance.get<{ response: QuotaTemplate[] }>(quotaTemplatesUrl)
            return data.response
        }
    })
}
