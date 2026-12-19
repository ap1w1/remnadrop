import {
    ActionIcon,
    Alert,
    Badge,
    Button,
    Flex,
    Group,
    Loader,
    NumberInput,
    Paper,
    Stack,
    Text,
    TextInput,
    Tooltip
} from '@mantine/core'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { TbPlus, TbRefresh, TbTrash } from 'react-icons/tb'

import { instance } from '@shared/api/axios'
import { hostsQueryKeys } from '@shared/api/hooks'
import { useIsMobile } from '@shared/hooks'

type Entry = {
    id: string
    ip: string
    is_active: boolean
    tcp_reachable: boolean | null
    last_checked_at: string | null
    rotation_minutes: number | null
    last_error: string | null
}

type RotationResult = {
    success: boolean
    previousIp?: string
    newIp?: string
    hostsUpdated?: number
    error?: string
}

function describeError(message: string) {
    if (/self.signed certificate|unable to verify|unable to get local issuer/i.test(message))
        return 'Панель не доверяет сертификату по этому адресу. Проверьте IP и порт API ноды.'
    if (/certificate has expired/i.test(message)) return 'Срок действия сертификата ноды истёк.'
    if (/ECONNREFUSED/i.test(message)) return 'Соединение отклонено. Проверьте порт API ноды.'
    if (/timeout|ETIMEDOUT/i.test(message)) return 'Нода не ответила вовремя.'
    if (message === 'Node TLS certificate is unavailable')
        return 'Не удалось прочитать сертификат ноды. Повторите проверку.'
    if (message === 'Node API returned incomplete system stats')
        return 'По этому адресу нет ожидаемого ответа API ноды. Проверьте IP и порт.'
    if (message === 'IP belongs to a different node')
        return 'Сертификат не совпадает с сертификатом выбранной ноды.'
    if (message.startsWith('Cannot verify node identity'))
        return 'Основной адрес недоступен. Нет сохранённого сертификата для сравнения.'
    if (message.startsWith('For first activation'))
        return 'Сначала добавьте и выберите текущий IP, который уже используется хостами ноды.'
    if (message === 'Only public IPv4 addresses are supported')
        return 'Укажите публичный IPv4 без маски подсети.'
    return message
}

export function NodeIpPoolCard({ nodeUuid }: { nodeUuid: string }) {
    const isMobile = useIsMobile()
    const queryClient = useQueryClient()
    const [ip, setIp] = useState('')
    const [minutes, setMinutes] = useState<number | string>('')
    const [busy, setBusy] = useState('')
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const base = `/api/nodes/${nodeUuid}/ip-pool`
    const {
        data: records = [],
        isPending,
        isError,
        refetch
    } = useQuery({
        queryKey: ['node-ip-pool', nodeUuid],
        queryFn: async ({ signal }) =>
            (await instance.get<{ response: Entry[] }>(base, { signal })).data.response,
        staleTime: 0,
        gcTime: 0
    })

    const action = async (id: string, fn: () => Promise<unknown>) => {
        setBusy(id)
        setError('')
        setMessage('')
        try {
            await fn()
        } catch (cause) {
            const detail = (cause as { response?: { data?: { message?: unknown } } }).response
                ?.data?.message
            const message = Array.isArray(detail) ? detail.join('. ') : detail
            setError(typeof message === 'string' ? describeError(message) : 'Не удалось выполнить операцию')
        } finally {
            // A rejected rotation can also update the last verification result.
            await refetch()
            setBusy('')
        }
    }

    const selectIp = (entry: Entry) =>
        action('rotate:' + entry.id, async () => {
            const { data } = await instance.post<{ response: RotationResult }>(
                `${base}/${entry.id}/rotate`
            )
            const result = data.response
            if (!result?.success) {
                setError(describeError(result?.error || 'Не удалось переключить IP'))
                return
            }
            void queryClient.invalidateQueries({ queryKey: hostsQueryKeys.getAllHosts.queryKey })
            setMessage(
                result.previousIp && result.newIp
                    ? `${result.previousIp} → ${result.newIp}. Обновлено хостов — ${result.hostsUpdated ?? 0}.`
                    : `Активный IP — ${entry.ip}.`
            )
        })

    return (
        <Stack gap="md">
            <form
                onSubmit={(event) => {
                    event.preventDefault()
                    if (!ip.trim() || busy || isPending || isError) return
                    void action('add', async () => {
                        await instance.post(base, {
                            ip: ip.trim(),
                            rotationMinutes: minutes === '' ? null : Number(minutes)
                        })
                        setIp('')
                        setMinutes('')
                    })
                }}
            >
                <Group align="end" gap="sm">
                    <TextInput
                        style={{ flex: '1 1 140px' }}
                        label="Резервный IPv4"
                        placeholder="Публичный IPv4"
                        value={ip}
                        disabled={!!busy}
                        onChange={(event) => setIp(event.currentTarget.value)}
                    />
                    <NumberInput
                        label="Интервал, мин"
                        placeholder="Вручную"
                        min={5}
                        max={525600}
                        allowDecimal={false}
                        disabled={!!busy}
                        value={minutes}
                        onChange={setMinutes}
                        w={135}
                    />
                    <Button
                        type="submit"
                        fullWidth={isMobile}
                        leftSection={<TbPlus size={16} />}
                        loading={busy === 'add'}
                        disabled={!ip.trim() || !!busy || isPending || isError}
                    >
                        Добавить
                    </Button>
                </Group>
            </form>
            {message && <Alert role="status" color="teal">{message}</Alert>}
            {error && (
                <Alert role="alert" color="red">
                    {error}
                </Alert>
            )}
            {isError ? (
                <Alert color="red" role="alert">
                    Не удалось загрузить IP-адреса.{' '}
                    <Button variant="subtle" size="compact-sm" onClick={() => void refetch()}>
                        Повторить
                    </Button>
                </Alert>
            ) : isPending ? (
                <Loader size="sm" mx="auto" />
            ) : !records.length ? (
                <Text ta="center" c="dimmed" py="md" size="sm">
                    Нет добавленных IP
                </Text>
            ) : (
                <Stack gap="xs" aria-live="polite">
                    {records.map((entry) => {
                        const verified = entry.tcp_reachable
                        const checking = busy === 'check:' + entry.id
                        return (
                            <Paper withBorder p="sm" radius="md" key={entry.id}>
                                <Flex
                                    direction={isMobile ? 'column' : 'row'}
                                    align={isMobile ? 'stretch' : 'center'}
                                    gap="sm"
                                >
                                    <Stack gap={4} w={isMobile ? '100%' : '32%'}>
                                        <Group gap={6}>
                                            <Text ff="monospace" fw={600} size="sm">
                                                {entry.ip}
                                            </Text>
                                            {entry.is_active && (
                                                <Badge color="teal" size="xs">
                                                    Активный
                                                </Badge>
                                            )}
                                        </Group>
                                        <Text size="xs" c="dimmed">
                                            {entry.rotation_minutes
                                                ? `Каждые ${entry.rotation_minutes} мин`
                                                : 'Вручную'}
                                        </Text>
                                    </Stack>
                                    <Stack gap={4} style={{ flex: 1, minWidth: 0 }}>
                                        <Badge
                                            color={
                                                checking || verified === null
                                                    ? 'gray'
                                                    : verified
                                                      ? 'teal'
                                                      : 'red'
                                            }
                                            variant="light"
                                        >
                                            {checking
                                                ? 'Проверяем…'
                                                : verified === null
                                                  ? 'Не проверен'
                                                  : verified
                                                    ? 'Нода подтверждена'
                                                    : 'Не подтверждена'}
                                        </Badge>
                                        {entry.last_checked_at && (
                                            <Text size="xs" c="dimmed">
                                                {new Date(entry.last_checked_at).toLocaleString(
                                                    'ru-RU'
                                                )}
                                            </Text>
                                        )}
                                    </Stack>
                                    <Group gap="xs" wrap="nowrap">
                                        <Tooltip label="Проверить связь с нодой">
                                            <ActionIcon
                                                size="lg"
                                                variant="light"
                                                loading={checking}
                                                disabled={!!busy}
                                                aria-label={`Проверить ${entry.ip}`}
                                                onClick={() =>
                                                    void action('check:' + entry.id, () =>
                                                        instance.post(`${base}/probe`, {
                                                            ip: entry.ip
                                                        })
                                                    )
                                                }
                                            >
                                                <TbRefresh size={17} />
                                            </ActionIcon>
                                        </Tooltip>
                                        <Button
                                            aria-label={`Выбрать ${entry.ip}`}
                                            size="sm"
                                            color="cyan"
                                            variant="light"
                                            style={{ flexGrow: isMobile ? 1 : 0 }}
                                            loading={busy === 'rotate:' + entry.id}
                                            disabled={!!busy || entry.is_active}
                                            onClick={() => void selectIp(entry)}
                                        >
                                            Выбрать
                                        </Button>
                                        <Tooltip label="Удалить IP">
                                            <ActionIcon
                                                size="lg"
                                                color="red"
                                                variant="subtle"
                                                disabled={!!busy || entry.is_active}
                                                loading={busy === 'delete:' + entry.id}
                                                aria-label={`Удалить ${entry.ip}`}
                                                onClick={() =>
                                                    void action('delete:' + entry.id, () =>
                                                        instance.delete(`${base}/${entry.id}`)
                                                    )
                                                }
                                            >
                                                <TbTrash size={17} />
                                            </ActionIcon>
                                        </Tooltip>
                                    </Group>
                                </Flex>
                                {!checking && entry.last_error && (
                                    <Text
                                        mt="xs"
                                        size="xs"
                                        c="red"
                                        style={{ overflowWrap: 'anywhere' }}
                                    >
                                        {describeError(entry.last_error)}
                                    </Text>
                                )}
                            </Paper>
                        )
                    })}
                </Stack>
            )}
            <Text c="dimmed" size="xs">
                При выборе панель заново проверит адрес и сертификат ноды. При успехе изменится
                только IPv4 связанных хостов. Адрес управления останется прежним.
            </Text>
            {!records.some(entry => entry.is_active) && !isPending && !isError && (
                <Text c="dimmed" size="xs">
                    Если у хостов один публичный IPv4, можно сразу выбрать резервный адрес.
                    Если адресов несколько, сначала добавьте и выберите текущий IPv4 хостов.
                </Text>
            )}
        </Stack>
    )
}
