import { Alert, Badge, Button, Group, NumberInput, Stack, Table, Text, TextInput, Title } from '@mantine/core'
import { useCallback, useEffect, useState } from 'react'
import { TbCopy, TbRefresh, TbRouter, TbTrash } from 'react-icons/tb'
import { instance } from '@shared/api/axios'
import { SectionCard } from '@shared/ui/section-card'

type Entry = { id: string; ip: string; is_active: boolean; tcp_reachable: boolean | null; last_checked_at: string | null; rotation_minutes: number | null; last_error: string | null }

export function NodeIpPoolCard({ nodeUuid }: { nodeUuid: string }) {
    const [records, setRecords] = useState<Entry[]>([])
    const [ip, setIp] = useState('')
    const [minutes, setMinutes] = useState<number | string>('')
    const [busy, setBusy] = useState('')
    const [error, setError] = useState('')
    const [copied, setCopied] = useState(false)
    const base = `/api/nodes/${nodeUuid}/ip-pool`
    const refresh = useCallback(async () => { const result = await instance.get(base); setRecords(result.data.response) }, [base])
    useEffect(() => { void refresh().catch(() => setError('Не удалось загрузить IP-адреса')) }, [refresh])

    const action = async (id: string, fn: () => Promise<unknown>) => {
        setBusy(id); setError('')
        try { await fn(); await refresh() }
        catch (cause) { setError((cause as { response?: { data?: { message?: string } } }).response?.data?.message ?? 'Ошибка операции') }
        finally { setBusy('') }
    }
    const copyToken = async () => {
        setError('')
        try { const result = await instance.get(`${base}/agent-token`); await navigator.clipboard.writeText(result.data.response.token); setCopied(true) }
        catch { setError('Не удалось скопировать токен агента') }
    }

    return <SectionCard.Root>
        <SectionCard.Section>
            <Group justify="space-between" align="start">
                <Stack gap={4}><Group><TbRouter size={20} /><Title order={5}>Управление IP</Title></Group><Text size="xs" c="dimmed">Резервные IPv4 для хостов выбранной ноды. Адрес управления нодой не меняется.</Text></Stack>
                <Button size="xs" variant="subtle" leftSection={<TbCopy size={14} />} onClick={() => void copyToken()}>{copied ? 'Токен скопирован' : 'Токен агента'}</Button>
            </Group>
        </SectionCard.Section>
        <SectionCard.Section><Stack gap="sm">
            {error && <Alert color="red">{error}</Alert>}
            <Group align="end"><TextInput style={{ flex: 1 }} label="Резервный публичный IPv4" placeholder="Публичный IPv4" value={ip} onChange={event => setIp(event.currentTarget.value)} /><NumberInput label="Интервал, мин" placeholder="Вручную" min={5} max={525600} value={minutes} onChange={setMinutes} w={140} /><Button loading={busy === 'add'} disabled={!ip.trim()} onClick={() => void action('add', () => instance.post(base, { ip, rotationMinutes: minutes === '' ? null : Number(minutes) }).then(() => setIp('')))}>Добавить</Button></Group>
            <Table.ScrollContainer minWidth={500}><Table highlightOnHover><Table.Thead><Table.Tr><Table.Th>IP</Table.Th><Table.Th>Проверка нодой</Table.Th><Table.Th>Период</Table.Th><Table.Th /></Table.Tr></Table.Thead><Table.Tbody>
                {records.map(entry => <Table.Tr key={entry.id}>
                    <Table.Td><Text ff="monospace" size="sm">{entry.ip}</Text>{entry.is_active && <Badge color="teal" size="xs">Активный</Badge>}</Table.Td>
                    <Table.Td><Badge color={entry.tcp_reachable === true ? 'teal' : entry.tcp_reachable === false ? 'red' : 'gray'} variant="light">{entry.tcp_reachable === true ? 'Нода подтверждена' : entry.tcp_reachable === false ? 'Не подтверждена' : 'Не проверен'}</Badge><Text size="xs" c="dimmed">{entry.last_checked_at ? new Date(entry.last_checked_at).toLocaleString('ru-RU') : '—'}</Text>{entry.last_error && <Text size="xs" c="red">{entry.last_error}</Text>}</Table.Td>
                    <Table.Td>{entry.rotation_minutes ? `${entry.rotation_minutes} мин` : 'Вручную'}</Table.Td>
                    <Table.Td><Group gap={4} wrap="nowrap"><Button size="compact-xs" variant="light" loading={busy === entry.id} aria-label={`Проверить ${entry.ip}`} onClick={() => void action(entry.id, () => instance.post(`${base}/probe`, { ip: entry.ip }))}><TbRefresh size={14} /></Button><Button size="compact-xs" color="cyan" variant="light" disabled={entry.is_active} onClick={() => void action(entry.id, () => instance.post(`${base}/${entry.id}/rotate`))}>Выбрать</Button><Button size="compact-xs" color="red" variant="subtle" disabled={entry.is_active} aria-label={`Удалить ${entry.ip}`} onClick={() => void action(entry.id, () => instance.delete(`${base}/${entry.id}`))}><TbTrash size={15} /></Button></Group></Table.Td>
                </Table.Tr>)}
                {!records.length && <Table.Tr><Table.Td colSpan={4}><Text ta="center" c="dimmed" py="md">Нет добавленных IP</Text></Table.Td></Table.Tr>}
            </Table.Tbody></Table></Table.ScrollContainer>
            <Text c="dimmed" size="xs">Установите IP-агент на ноде и разрешите панели TCP-подключение к порту 30271. Агент подтверждает адрес интерфейса и отвечает на одноразовый запрос; проверка не меняет IP или конфигурацию Xray.</Text>
        </Stack></SectionCard.Section>
    </SectionCard.Root>
}
