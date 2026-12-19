import {
    Alert,
    Anchor,
    Badge,
    Button,
    Card,
    Group,
    Loader,
    Pagination,
    Progress,
    Select,
    SimpleGrid,
    Stack,
    Table,
    Text,
    TextInput
} from '@mantine/core'
import { useDebouncedValue } from '@mantine/hooks'
import { useQuery } from '@tanstack/react-query'
import {
    bytesLabel,
    quotaPairLabels,
    QuotaPairSummary,
    useQuotaInbounds,
    type QuotaNodes
} from '@widgets/dashboard/users/node-quota-targets'
import { useState } from 'react'
import { TbSearch } from 'react-icons/tb'
import { Link } from 'react-router'

import { instance } from '@shared/api/axios'
import {
    quotaTemplatesKey,
    quotaTemplatesUrl,
    type QuotaPair,
    type QuotaTemplate
} from '@shared/api/hooks/users/quota-templates'
import { ROUTES } from '@shared/constants'
import { SEARCH_PARAMS } from '@shared/constants/search-params'
import { useIsMobile } from '@shared/hooks'
import { nodeOptionLabel } from '@shared/utils/misc/node-option-label'

const scopes = { node: 'Все инбаунды', inbound: 'Один инбаунд', template: 'По шаблону' }
type Assignment = {
    userUuid: string
    username: string
    telegramId: string | null
    groupUuid: string
    name: string
    scope: keyof typeof scopes
    templateUuid: string | null
    templateName: string | null
    inboundUuid: string | null
    inboundTag: string | null
    nodeUuids: string[]
    targets: QuotaPair[]
    limitBytes: string
    usedBytes: string
    remainingBytes: string
    blocked: boolean
    resetAt: string | null
}
type Results = { total: number; page: number; pageSize: number; items: Assignment[] }
type Filters = Partial<
    Record<'scope' | 'templateUuid' | 'nodeUuid' | 'inboundUuid' | 'status', string>
>

function UsageProgress({ row }: { row: Assignment }) {
    const limit = BigInt(row.limitBytes)
    const used = BigInt(row.usedBytes)
    const percent = used >= limit ? 100 : Number((used * 1000n) / limit) / 10
    const label = `Использовано ${percent.toLocaleString('ru-RU')}% квоты`
    return (
        <Progress
            mt={4}
            size="xs"
            value={percent}
            color={row.blocked || percent === 100 ? 'red' : percent >= 80 ? 'orange' : 'teal'}
            title={label}
            aria-label={label}
        />
    )
}

export function QuotaAssignments({
    nodes,
    templates
}: {
    nodes: QuotaNodes
    templates: QuotaTemplate[]
}) {
    const mobile = useIsMobile()
    const inbounds = useQuotaInbounds(nodes)
    const nodeNames = new Map(nodes.map((node) => [node.uuid, node.name]))
    const labels = quotaPairLabels(nodes)
    const [page, setPage] = useState(1)
    const [search, setSearch] = useState('')
    const [query] = useDebouncedValue(search.trim(), 250)
    const [filters, setFilters] = useState<Filters>({})
    const params = { ...filters, search: query || undefined, page, pageSize: 25 }
    const assignments = useQuery({
        queryKey: [...quotaTemplatesKey, 'assignments', params],
        queryFn: async ({ signal }) => {
            const { data } = await instance.get<{ response: Results }>(
                `${quotaTemplatesUrl}/assignments`,
                { params, signal }
            )
            return data.response
        },
        refetchInterval: 30000
    })
    const filter = (key: keyof Filters) => ({
        clearable: true,
        searchable: true,
        placeholder: 'Все',
        value: filters[key] ?? null,
        onChange: (value: string | null) => {
            setPage(1)
            setFilters((previous) => ({ ...previous, [key]: value ?? undefined }))
        }
    })
    const clear = () => {
        setPage(1)
        setSearch('')
        setFilters({})
    }

    const user = (row: Assignment) => (
        <Stack gap={2}>
            <Anchor
                component={Link}
                to={`${ROUTES.DASHBOARD.MANAGEMENT.USERS}?${SEARCH_PARAMS.USER}=${row.userUuid}`}
                size="sm"
                fw={600}
                style={{ overflowWrap: 'anywhere' }}
            >
                {row.username}
            </Anchor>
            {row.telegramId && (
                <Text size="xs" c="dimmed">
                    Telegram {row.telegramId}
                </Text>
            )}
        </Stack>
    )
    const quota = (row: Assignment) => (
        <Stack gap={2} style={{ overflowWrap: 'anywhere' }}>
            <Text fw={600} size="sm">
                {row.name}
            </Text>
            {row.scope === 'template' ? (
                <>
                    {row.templateName && row.templateName !== row.name && (
                        <Text size="xs">Шаблон «{row.templateName}»</Text>
                    )}
                    <QuotaPairSummary labels={labels} targets={row.targets} />
                </>
            ) : (
                <Text size="xs" c="dimmed">
                    {row.inboundTag ?? row.inboundUuid ?? scopes.node} ·{' '}
                    {row.nodeUuids.map((uuid) => nodeNames.get(uuid) ?? uuid).join(', ')}
                </Text>
            )}
        </Stack>
    )
    const state = (row: Assignment) => (
        <Badge color={row.blocked ? 'red' : 'teal'} variant="light" size="sm">
            {row.blocked ? 'Заблокирована' : 'Активна'}
        </Badge>
    )
    const reset = (row: Assignment) =>
        row.resetAt
            ? new Date(row.resetAt).toLocaleString('ru-RU', {
                  dateStyle: 'short',
                  timeStyle: 'short'
              })
            : '—'
    const fields = (row: Assignment) => [
        ['Лимит', bytesLabel(row.limitBytes)],
        ['Расход', bytesLabel(row.usedBytes)],
        ['Остаток', bytesLabel(row.remainingBytes)],
        ['Сброс', reset(row)]
    ]
    const { data } = assignments
    return (
        <Stack gap="md">
            <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }} spacing="sm">
                <TextInput
                    label="Пользователь или группа"
                    placeholder="Имя, UUID или Telegram ID"
                    maxLength={200}
                    leftSection={<TbSearch size={16} />}
                    value={search}
                    onChange={(event) => {
                        setSearch(event.currentTarget.value)
                        setPage(1)
                    }}
                />
                <Select
                    label="Тип квоты"
                    {...filter('scope')}
                    data={Object.entries(scopes).map(([value, label]) => ({ value, label }))}
                />
                <Select
                    label="Шаблон квоты"
                    {...filter('templateUuid')}
                    data={templates.map((item) => ({ value: item.id, label: item.name }))}
                />
                <Select
                    label="Нода"
                    {...filter('nodeUuid')}
                    data={nodes.map((node) => ({ value: node.uuid, label: nodeOptionLabel(node) }))}
                />
                <Select label="Инбаунд" {...filter('inboundUuid')} data={inbounds} />
                <Select
                    label="Статус"
                    {...filter('status')}
                    data={[
                        { value: 'active', label: 'Активные' },
                        { value: 'blocked', label: 'Заблокированные' }
                    ]}
                />
            </SimpleGrid>
            <Group justify="space-between" gap="xs">
                <Group gap="xs">
                    {data && <Text size="sm">Найдено квот — {data.total}</Text>}
                    {assignments.isFetching && <Loader size="xs" />}
                </Group>
                <Group gap="xs">
                    <Button size="xs" variant="subtle" onClick={clear}>
                        Сбросить фильтры
                    </Button>
                    <Button size="xs" variant="light" onClick={() => void assignments.refetch()}>
                        Обновить
                    </Button>
                </Group>
            </Group>
            {assignments.isError && <Alert color="red">Не удалось обновить список квот.</Alert>}
            {data && !data.items.length && (
                <Text size="sm" c="dimmed">
                    Квоты не найдены.
                </Text>
            )}
            {data &&
                data.items.length > 0 &&
                (mobile ? (
                    data.items.map((row) => (
                        <Card
                            withBorder
                            radius="md"
                            key={row.groupUuid}
                            data-testid="quota-assignment"
                        >
                            <Stack gap="sm">
                                <Group justify="space-between">
                                    {user(row)}
                                    {state(row)}
                                </Group>
                                {quota(row)}
                                <SimpleGrid cols={2} spacing="xs">
                                    {fields(row).map(([label, value]) => (
                                        <div key={label}>
                                            <Text c="dimmed" size="xs">
                                                {label}
                                            </Text>
                                            <Text size="sm">{value}</Text>
                                            {label === 'Расход' && <UsageProgress row={row} />}
                                        </div>
                                    ))}
                                </SimpleGrid>
                            </Stack>
                        </Card>
                    ))
                ) : (
                    <Table.ScrollContainer minWidth={880}>
                        <Table verticalSpacing="sm" highlightOnHover>
                            <Table.Thead>
                                <Table.Tr>
                                    {[
                                        'Пользователь',
                                        'Квота',
                                        'Лимит',
                                        'Расход',
                                        'Остаток',
                                        'Сброс',
                                        'Статус'
                                    ].map((label) => (
                                        <Table.Th key={label}>{label}</Table.Th>
                                    ))}
                                </Table.Tr>
                            </Table.Thead>
                            <Table.Tbody>
                                {data.items.map((row) => (
                                    <Table.Tr key={row.groupUuid} data-testid="quota-assignment">
                                        <Table.Td maw={180}>{user(row)}</Table.Td>
                                        <Table.Td maw={320}>{quota(row)}</Table.Td>
                                        {fields(row).map(([label, value]) => (
                                            <Table.Td key={label} style={{ whiteSpace: 'nowrap' }}>
                                                {value}
                                                {label === 'Расход' && <UsageProgress row={row} />}
                                            </Table.Td>
                                        ))}
                                        <Table.Td>{state(row)}</Table.Td>
                                    </Table.Tr>
                                ))}
                            </Table.Tbody>
                        </Table>
                    </Table.ScrollContainer>
                ))}
            {data && (page > 1 || data.total > data.pageSize) && (
                <Pagination
                    size="sm"
                    value={page}
                    total={Math.ceil(data.total / data.pageSize)}
                    onChange={setPage}
                    siblings={mobile ? 0 : 1}
                />
            )}
        </Stack>
    )
}
