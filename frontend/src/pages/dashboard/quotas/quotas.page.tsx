import {
    Alert,
    Badge,
    Button,
    Card,
    Group,
    Loader,
    Modal,
    Stack,
    Tabs,
    Text,
    Title
} from '@mantine/core'
import {
    pairKeys,
    quotaPairOptions,
    QuotaPairSummary
} from '@widgets/dashboard/users/node-quota-targets'
import { useState } from 'react'
import { TbPlus } from 'react-icons/tb'

import { queryClient } from '@shared/api'
import { instance } from '@shared/api/axios'
import { useGetNodes, usersQueryKeys } from '@shared/api/hooks'
import {
    quotaTemplatesKey,
    quotaTemplatesUrl,
    useQuotaTemplates,
    type QuotaTemplate
} from '@shared/api/hooks/users/quota-templates'
import { Page } from '@shared/ui'

import { QuotaAssignments } from './quota-assignments'
import { QuotaTemplateEditor } from './quota-template-editor'

type Preview = {
    eligibleCount: number
    batchCount: number
    remainingCount: number
    conflictCount: number
    previewToken: string
}
type Migration = { migratedCount: number; conflictCount: number; remainingCount: number }
type Dialog =
    | { kind: 'new' }
    | { kind: 'edit'; template: QuotaTemplate }
    | { kind: 'preview'; template: QuotaTemplate; preview: Preview }

export function QuotasPage() {
    const nodesQuery = useGetNodes()
    const nodes = nodesQuery.data ?? []
    const templates = useQuotaTemplates()
    const [dialog, setDialog] = useState<Dialog | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const [nextBatch, setNextBatch] = useState<QuotaTemplate>()
    const options = quotaPairOptions(nodes)
    const labels = new Map(options.map((option) => [option.value, option.label]))

    const openEditor = (template?: QuotaTemplate) => {
        setMessage('')
        setError('')
        setDialog(template ? { kind: 'edit', template } : { kind: 'new' })
    }

    const run = async (action: () => Promise<string | void>) => {
        setBusy(true)
        setNextBatch(undefined)
        setError('')
        setMessage('')
        try {
            const result = await action()
            if (result) {
                setDialog(null)
                setMessage(result)
                await queryClient.invalidateQueries({ queryKey: quotaTemplatesKey })
            }
        } catch (e) {
            const response = (e as { response?: { data?: { message?: string } } }).response
            const reason = response?.data?.message
            setError(reason === 'Template name already exists'
                ? 'Шаблон с таким названием уже существует. Выберите другое название.'
                : reason || 'Не удалось выполнить действие. Повторите попытку.')
        } finally {
            setBusy(false)
        }
    }

    const remove = (template: QuotaTemplate) => {
        if (!window.confirm(`Удалить шаблон «${template.name}»?`)) return
        void run(async () => {
            await instance.delete(`${quotaTemplatesUrl}/${template.id}`)
            return 'Шаблон удалён'
        })
    }

    const preview = (template: QuotaTemplate) =>
        run(async () => {
            const { data } = await instance.post<{ response: Preview }>(
                `${quotaTemplatesUrl}/${template.id}/preview`
            )
            setDialog({ kind: 'preview', template, preview: data.response })
        })

    const migrate = () =>
        run(async () => {
            if (dialog?.kind !== 'preview' || !dialog.preview.batchCount) return
            const { data } = await instance.post<{ response: Migration }>(
                `${quotaTemplatesUrl}/${dialog.template.id}/migrate`,
                { previewToken: dialog.preview.previewToken }
            )
            await queryClient.invalidateQueries({ queryKey: usersQueryKeys._def })
            const { migratedCount, conflictCount, remainingCount } = data.response
            if (remainingCount) setNextBatch(dialog.template)
            return `Перенесено групп — ${migratedCount}. Осталось — ${remainingCount}. Пропущено из-за конфликтов — ${conflictCount}.`
        })

    const errorBanner = error && (
        <Alert color="red" role="alert">
            {error}
        </Alert>
    )
    const loading = nodesQuery.isLoading || templates.isLoading
    const failed = nodesQuery.isError || templates.isError

    return (
        <Page title="Квоты">
            <Stack gap="md">
                <Title order={2}>Квоты</Title>
                <Tabs defaultValue="templates" keepMounted={false}>
                    <Tabs.List>
                        <Tabs.Tab value="templates">Шаблоны</Tabs.Tab>
                        <Tabs.Tab value="assignments">Квоты пользователей</Tabs.Tab>
                    </Tabs.List>
                    <Tabs.Panel value="assignments" pt="md">
                        <QuotaAssignments nodes={nodes} templates={templates.data ?? []} />
                    </Tabs.Panel>
                    <Tabs.Panel value="templates" pt="md">
                        <Stack gap="md">
                            <Group justify="space-between" align="center">
                                <Text size="sm" c="dimmed" style={{ flex: '1 1 400px' }}>
                                    Шаблон объединяет инбаунды на одной или нескольких нодах.
                                    Выберите его в карточке пользователя и укажите объём трафика. У
                                    каждого пользователя свой лимит и свой счётчик.
                                </Text>
                                <Button
                                    leftSection={<TbPlus size={16} />}
                                    disabled={busy || loading || failed || !options.length}
                                    onClick={() => openEditor()}
                                >
                                    Создать шаблон
                                </Button>
                            </Group>
                            {loading && <Loader size="sm" />}
                            {failed && (
                                <Alert color="red">
                                    Не удалось загрузить шаблоны или ноды.
                                    <Button
                                        variant="subtle"
                                        size="xs"
                                        onClick={() => {
                                            void templates.refetch()
                                            void nodesQuery.refetch()
                                        }}
                                    >
                                        Обновить
                                    </Button>
                                </Alert>
                            )}
                            {!dialog && errorBanner}
                            {message && (
                                <Alert color="teal" role="status">
                                    {message}
                                    {nextBatch && (
                                        <Button
                                            size="xs"
                                            variant="subtle"
                                            disabled={busy}
                                            onClick={() => void preview(nextBatch)}
                                        >
                                            Проверить следующую часть
                                        </Button>
                                    )}
                                </Alert>
                            )}
                            {!loading && !failed && !options.length && (
                                <Alert color="yellow">
                                    Для создания шаблона включите хотя бы один инбаунд на ноде.
                                </Alert>
                            )}
                            {!loading && !failed && !templates.data?.length && (
                                <Card withBorder radius="md" p="lg">
                                    <Text fw={600}>Шаблонов пока нет</Text>
                                    <Text size="sm" c="dimmed">
                                        После создания шаблона можно проверить, какие старые лимиты
                                        нод подходят для переноса.
                                    </Text>
                                </Card>
                            )}
                            {templates.data?.map((template) => {
                                const inactive = pairKeys(template.targets).some(
                                    (key) => !labels.has(key)
                                )
                                return (
                                    <Card
                                        key={template.id}
                                        withBorder
                                        radius="md"
                                        p="md"
                                        data-testid="quota-template"
                                    >
                                        <Stack gap="sm">
                                            <Group justify="space-between">
                                                <Text fw={600} style={{ overflowWrap: 'anywhere' }}>
                                                    {template.name}
                                                </Text>
                                                <Badge variant="light" color="violet">
                                                    Назначений — {template.assignedCount}
                                                </Badge>
                                            </Group>
                                            <QuotaPairSummary
                                                labels={labels}
                                                targets={template.targets}
                                            />
                                            {!loading && inactive && (
                                                <Text size="sm" c="yellow">
                                                    Часть инбаундов недоступна. Проверьте профили
                                                    нод.
                                                </Text>
                                            )}
                                            <Group gap="xs">
                                                <Button
                                                    size="xs"
                                                    variant="light"
                                                    disabled={busy || inactive}
                                                    onClick={() => void preview(template)}
                                                >
                                                    Проверить перенос
                                                </Button>
                                                <Button
                                                    size="xs"
                                                    variant="subtle"
                                                    disabled={busy}
                                                    onClick={() => openEditor(template)}
                                                >
                                                    Редактировать
                                                </Button>
                                                <Button
                                                    size="xs"
                                                    variant="subtle"
                                                    color="red"
                                                    disabled={busy || template.assignedCount > 0}
                                                    onClick={() => remove(template)}
                                                >
                                                    Удалить
                                                </Button>
                                            </Group>
                                        </Stack>
                                    </Card>
                                )
                            })}
                        </Stack>
                    </Tabs.Panel>
                </Tabs>
                <Modal
                    opened={Boolean(dialog)}
                    centered
                    size="lg"
                    onClose={() => {
                        if (!busy) {
                            setDialog(null)
                            setError('')
                        }
                    }}
                    title={
                        dialog?.kind === 'preview'
                            ? 'Перенос лимитов нод'
                            : dialog?.kind === 'edit'
                              ? 'Редактировать шаблон квоты'
                              : 'Новый шаблон квоты'
                    }
                >
                    {dialog && (
                        <Stack>
                            {errorBanner}
                            {dialog.kind === 'preview' ? (
                                <>
                                    <Text fw={600}>{dialog.template.name}</Text>
                                    <QuotaPairSummary
                                        labels={labels}
                                        targets={dialog.template.targets}
                                    />
                                    <Text size="sm">
                                        Перенос заменит старые лимиты для всех инбаундов на лимиты
                                        только для указанных пар. Учитываются группы с точно таким
                                        же набором нод. Остаток трафика у каждого пользователя
                                        сохранится. Остальные инбаунды выйдут из этих групп.
                                    </Text>
                                    <Alert color={dialog.preview.conflictCount ? 'yellow' : 'blue'}>
                                        <Text size="sm">
                                            Подходящих групп — {dialog.preview.eligibleCount}
                                        </Text>
                                        <Text size="sm" fw={600}>
                                            Будет перенесено сейчас — {dialog.preview.batchCount}
                                        </Text>
                                        <Text size="sm">
                                            Останется после переноса —{' '}
                                            {dialog.preview.remainingCount}
                                        </Text>
                                        <Text size="sm">
                                            Будут пропущены из-за конфликтов —{' '}
                                            {dialog.preview.conflictCount}
                                        </Text>
                                    </Alert>
                                    <Group justify="flex-end">
                                        <Button
                                            variant="subtle"
                                            disabled={busy}
                                            onClick={() => setDialog(null)}
                                        >
                                            Отмена
                                        </Button>
                                        <Button
                                            loading={busy}
                                            disabled={!dialog.preview.batchCount || Boolean(error)}
                                            onClick={() => void migrate()}
                                        >
                                            Подтвердить перенос
                                        </Button>
                                    </Group>
                                </>
                            ) : (
                                <QuotaTemplateEditor
                                    template={dialog.kind === 'edit' ? dialog.template : undefined}
                                    options={options}
                                    labels={labels}
                                    nodes={nodes}
                                    busy={busy}
                                    run={run}
                                />
                            )}
                        </Stack>
                    )}
                </Modal>
            </Stack>
        </Page>
    )
}
