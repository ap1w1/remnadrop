import type { GetAllNodesCommand } from '@remnawave/backend-contract'

import { MultiSelect, Select, Text } from '@mantine/core'

import { useGetConfigProfiles } from '@shared/api/hooks'
import type { QuotaPair, QuotaTemplate } from '@shared/api/hooks/users/quota-templates'
import { nodeOptionLabel } from '@shared/utils/misc/node-option-label'

export type QuotaNodes = GetAllNodesCommand.Response['response']
export type QuotaTargets = { inboundUuid?: string; nodeUuids: string[] }

const allInbounds = { value: 'all', label: 'Все инбаунды' }

export function bytesLabel(raw: string) {
    const value = BigInt(raw)
    const units = ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ', 'ПиБ', 'ЭиБ']
    let divisor = 1n,
        unit = 0
    while (unit < units.length - 1 && value >= divisor * 1024n) {
        divisor *= 1024n
        unit++
    }
    const displayed = Number((value * 100n + divisor / 2n) / divisor) / 100
    return displayed.toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ' + units[unit]
}

export function quotaKey(nodeUuid: string, inboundUuid?: string | null) {
    return `${nodeUuid}:${inboundUuid ?? ''}`
}

export function pairKeys(pairs: QuotaPair[]) {
    return pairs.map((pair) => quotaKey(pair.nodeUuid, pair.inboundUuid))
}

export function quotaPairOptions(nodes: QuotaNodes) {
    return nodes.flatMap((node) =>
        node.configProfile.activeInbounds.map((inbound) => ({
            value: quotaKey(node.uuid, inbound.uuid),
            label: `${inbound.tag} · ${nodeOptionLabel(node)}`,
            pair: { nodeUuid: node.uuid, inboundUuid: inbound.uuid }
        }))
    )
}

export function quotaPairLabels(nodes: QuotaNodes) {
    return new Map(quotaPairOptions(nodes).map((option) => [option.value, option.label]))
}

export function QuotaPairSummary({
    labels,
    targets
}: {
    labels: Map<string, string>
    targets: QuotaPair[]
}) {
    return (
        <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
            {pairKeys(targets)
                .map((key) => labels.get(key) ?? `Недоступно (${key})`)
                .join(' • ')}
        </Text>
    )
}

export function QuotaTemplateSelector({
    templates,
    labels,
    assigned,
    value,
    onChange
}: {
    templates: QuotaTemplate[]
    labels: Map<string, string>
    assigned: Set<string>
    value?: string
    onChange: (uuid?: string) => void
}) {
    if (!templates.length && !value) return null
    const options = templates.map((template) => {
        const keys = pairKeys(template.targets)
        const reason = keys.some((key) => assigned.has(key))
            ? 'есть пересечение с другой группой'
            : keys.some((key) => !labels.has(key))
              ? 'инбаунд недоступен'
              : ''
        return {
            value: template.id,
            label: reason ? `${template.name} (${reason})` : template.name,
            disabled: Boolean(reason)
        }
    })
    return (
        <Select
            label="Шаблон квоты"
            data={[{ value: 'manual', label: 'Без шаблона' }, ...options]}
            searchable
            allowDeselect={false}
            value={value ?? 'manual'}
            onChange={(next) => onChange(next && next !== 'manual' ? next : undefined)}
            error={
                value && !options.some((option) => option.value === value && !option.disabled)
                    ? 'Шаблон недоступен. Выберите другой шаблон.'
                    : undefined
            }
        />
    )
}

export function availableQuotaNodes(
    nodes: QuotaNodes,
    assigned: Set<string>,
    inboundUuid?: string
) {
    return nodes.filter(
        (node) =>
            !assigned.has(quotaKey(node.uuid, inboundUuid)) &&
            (!inboundUuid ||
                node.configProfile.activeInbounds.some((inbound) => inbound.uuid === inboundUuid))
    )
}

export function useQuotaInbounds(nodes: QuotaNodes) {
    const { data } = useGetConfigProfiles()
    const active = new Set(
        nodes.flatMap((node) => node.configProfile.activeInbounds.map((i) => i.uuid))
    )
    return (data?.configProfiles ?? []).flatMap((profile) =>
        profile.inbounds
            .filter((inbound) => active.has(inbound.uuid))
            .map((inbound) => ({
                value: inbound.uuid,
                label: `${inbound.tag} · ${profile.name}`
            }))
    )
}

export function quotaScopeLabel(
    inbounds: ReturnType<typeof useQuotaInbounds>,
    uuid?: string | null,
    tag?: string | null
) {
    if (!uuid) return allInbounds.label
    return inbounds.find((option) => option.value === uuid)?.label ?? tag ?? uuid
}

type Props = {
    nodes: QuotaNodes
    inbounds: ReturnType<typeof useQuotaInbounds>
    assigned: Set<string>
    value: QuotaTargets
    onChange: (value: QuotaTargets) => void
    locked?: boolean
    inboundTag?: string | null
}

export function NodeQuotaTargets({
    nodes,
    inbounds,
    assigned,
    value,
    onChange,
    locked,
    inboundTag
}: Props) {
    const { inboundUuid, nodeUuids } = value
    const available = availableQuotaNodes(nodes, assigned, inboundUuid)
    const unavailable = nodeUuids.filter((uuid) => !available.some((node) => node.uuid === uuid))
    const options = available.map((node) => ({ value: node.uuid, label: nodeOptionLabel(node) }))
    // Keep stale selections removable if the active profile changes while the editor is open.
    for (const uuid of unavailable) {
        const node = nodes.find((item) => item.uuid === uuid)
        options.push({ value: uuid, label: `${node?.name ?? uuid} (недоступна)` })
    }

    return (
        <>
            {locked ? (
                <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
                    {quotaScopeLabel(inbounds, inboundUuid, inboundTag)}
                </Text>
            ) : (
                <Select
                    label="Инбаунд"
                    searchable
                    allowDeselect={false}
                    data={[allInbounds, ...inbounds]}
                    value={inboundUuid ?? allInbounds.value}
                    nothingFoundMessage="Инбаунд не найден"
                    onChange={(selected) => {
                        if (!selected) return
                        const next = selected === allInbounds.value ? undefined : selected
                        const eligible = availableQuotaNodes(nodes, assigned, next)
                        onChange({
                            inboundUuid: next,
                            nodeUuids: nodeUuids.filter((uuid) =>
                                eligible.some((node) => node.uuid === uuid)
                            )
                        })
                    }}
                />
            )}
            {inboundUuid && (
                <Text size="xs" c="dimmed">
                    Лимит общий для этого инбаунда на выбранных нодах. Если исчерпан лимит всей
                    ноды, на ней блокируются все инбаунды.
                </Text>
            )}
            <MultiSelect
                searchable
                label="Ноды группы"
                placeholder="Выберите ноды"
                nothingFoundMessage="Нет доступных нод"
                data={options}
                value={nodeUuids}
                onChange={(selected) => onChange({ inboundUuid, nodeUuids: selected })}
                error={unavailable.length ? 'Уберите недоступные ноды из группы' : undefined}
                maxValues={20}
            />
        </>
    )
}
