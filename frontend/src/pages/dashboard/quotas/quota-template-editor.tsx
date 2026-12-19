import { Alert, Badge, Button, Group, MultiSelect, Stack, Text, TextInput } from '@mantine/core'
import {
    pairKeys,
    quotaKey,
    quotaPairOptions,
    QuotaPairSummary,
    type QuotaNodes
} from '@widgets/dashboard/users/node-quota-targets'
import { isAxiosError } from 'axios'
import { useState } from 'react'

import { queryClient } from '@shared/api'
import { instance } from '@shared/api/axios'
import { usersQueryKeys } from '@shared/api/hooks'
import {
    quotaTemplatesUrl,
    type QuotaPair,
    type QuotaTemplate
} from '@shared/api/hooks/users/quota-templates'

type Changes = {
    previewToken: string
    assignedCount: number
    blockedCount: number
    conflictCount: number
    addedTargets: QuotaPair[]
    removedTargets: QuotaPair[]
}
type Draft = Pick<QuotaTemplate, 'name' | 'targets'>
type Review = { draft: Draft; changes: Changes; stale: boolean }
type Props = {
    template?: QuotaTemplate
    nodes: QuotaNodes
    options: ReturnType<typeof quotaPairOptions>
    labels: Map<string, string>
    busy: boolean
    run: (action: () => Promise<string | void>) => Promise<void>
}

export function QuotaTemplateEditor({ template, nodes, options, labels, busy, run }: Props) {
    const [name, setName] = useState(template?.name ?? '')
    const [selected, setSelected] = useState(() => pairKeys(template?.targets ?? []))
    const [review, setReview] = useState<Review>()
    const original = new Set(pairKeys(template?.targets ?? []))
    const modified = selected.length !== original.size || selected.some((key) => !original.has(key))
    const unavailable = selected.filter((key) => !labels.has(key))
    const disabled =
        !name.trim() ||
        !selected.length ||
        (template && !modified ? name.trim() === template.name : unavailable.length > 0)
    const descriptions = new Map(labels)
    for (const pair of template?.targets ?? []) {
        const key = quotaKey(pair.nodeUuid, pair.inboundUuid)
        if (!labels.has(key)) {
            const node = nodes.find((item) => item.uuid === pair.nodeUuid)
            descriptions.set(
                key,
                `Недоступно · ${node?.name ?? pair.nodeUuid} · ${pair.inboundUuid}`
            )
        }
    }

    const submit = () =>
        run(async () => {
            if (disabled) return
            if (template && !modified) {
                await instance.put(`${quotaTemplatesUrl}/${template.id}`, { name: name.trim() })
                return 'Шаблон переименован'
            }
            const draft: Draft = {
                name: name.trim(),
                targets: options
                    .filter((option) => selected.includes(option.value))
                    .map((option) => option.pair)
            }
            if (!template) {
                await instance.post(quotaTemplatesUrl, draft)
                return 'Шаблон создан. Теперь его можно выбрать в карточке пользователя.'
            }
            const { data } = await instance.post<{ response: Changes }>(
                `${quotaTemplatesUrl}/${template.id}/changes/preview`,
                draft
            )
            if (!data.response.addedTargets.length && !data.response.removedTargets.length) {
                return 'Этот состав уже применяется. Проверьте текущее название шаблона.'
            }
            // Confirm this exact snapshot, even if the list of available nodes refreshes.
            setReview({ draft, changes: data.response, stale: false })
        })

    const confirm = () =>
        run(async () => {
            if (
                !template ||
                !review ||
                review.stale ||
                review.changes.conflictCount ||
                unavailable.length
            )
                return
            try {
                const { data } = await instance.put<{
                    response: { success: true; queuedCount: number }
                }>(`${quotaTemplatesUrl}/${template.id}`, {
                    ...review.draft,
                    previewToken: review.changes.previewToken
                })
                await queryClient.invalidateQueries({ queryKey: usersQueryKeys._def })
                return data.response.queuedCount
                    ? `Шаблон обновлён. В очереди синхронизации — ${data.response.queuedCount}. Изменения доступа применятся на нодах постепенно.`
                    : 'Шаблон обновлён'
            } catch (error) {
                if (!isAxiosError(error) || error.response?.status !== 409) throw error
                if (error.response.data?.message === 'Template name already exists') {
                    setReview(undefined)
                    throw error
                }
                setReview({ ...review, stale: true })
            }
        })

    if (review && template) {
        const { addedTargets, removedTargets, assignedCount, blockedCount, conflictCount } =
            review.changes
        return (
            <>
                <Stack gap="xs">
                    <Text fw={600} style={{ overflowWrap: 'anywhere' }}>
                        {review.draft.name}
                    </Text>
                    <Group gap="xs">
                        <Badge variant="light">Назначений — {assignedCount}</Badge>
                        <Badge variant="light" color="gray">
                            Заблокировано — {blockedCount}
                        </Badge>
                        <Badge variant="light" color={conflictCount ? 'red' : 'teal'}>
                            Конфликтов — {conflictCount}
                        </Badge>
                    </Group>
                    <Text size="sm" fw={600} c="teal">
                        К добавлению — {addedTargets.length}
                    </Text>
                    {!!addedTargets.length && (
                        <QuotaPairSummary labels={descriptions} targets={addedTargets} />
                    )}
                    <Text size="sm" fw={600} c="red">
                        К удалению — {removedTargets.length}
                    </Text>
                    {!!removedTargets.length && (
                        <QuotaPairSummary labels={descriptions} targets={removedTargets} />
                    )}
                </Stack>
                <Text size="sm">
                    Состав изменится у всех пользователей шаблона. Лимит, расход и остаток каждого
                    пользователя сохранятся. Ноды получат изменения постепенно в фоновом режиме.
                </Text>
                {review.stale && (
                    <Alert color="yellow">
                        Просмотр устарел. Обновите его и проверьте изменения перед подтверждением.
                    </Alert>
                )}
                {unavailable.length > 0 && (
                    <Alert color="red">
                        Список инбаундов изменился. Вернитесь к редактированию и уберите недоступные
                        пары.
                    </Alert>
                )}
                {conflictCount > 0 && (
                    <Alert color="red">
                        У части пользователей выбранные пары уже входят в другие квоты. Устраните
                        конфликты или измените состав шаблона.
                    </Alert>
                )}
                <Group justify="flex-end">
                    <Button variant="subtle" disabled={busy} onClick={() => setReview(undefined)}>
                        К редактированию
                    </Button>
                    {review.stale || conflictCount > 0 ? (
                        <Button disabled={disabled} loading={busy} onClick={() => void submit()}>
                            Обновить просмотр
                        </Button>
                    ) : (
                        <Button disabled={disabled} loading={busy} onClick={() => void confirm()}>
                            Подтвердить изменения
                        </Button>
                    )}
                </Group>
            </>
        )
    }

    return (
        <>
            <TextInput
                label="Название шаблона"
                value={name}
                maxLength={80}
                disabled={busy}
                onChange={(event) => setName(event.currentTarget.value)}
            />
            <MultiSelect
                searchable
                disabled={busy}
                label="Ноды и инбаунды"
                placeholder="Найдите ноду или инбаунд"
                description="Выберите до 100 пар нод и активных инбаундов."
                data={[...labels.keys(), ...unavailable].map((value) => ({
                    value,
                    label: descriptions.get(value) ?? value
                }))}
                value={selected}
                nothingFoundMessage="Нет подходящих инбаундов"
                maxValues={100}
                onChange={setSelected}
            />
            {unavailable.length > 0 && (
                <Alert color="yellow">
                    <Text size="sm">
                        Недоступных пар — {unavailable.length}. Чтобы изменить состав, уберите их.
                    </Text>
                    <Button
                        size="xs"
                        variant="subtle"
                        disabled={busy}
                        onClick={() => setSelected(selected.filter((key) => labels.has(key)))}
                    >
                        Убрать недоступные
                    </Button>
                </Alert>
            )}
            <Group justify="flex-end">
                <Button loading={busy} disabled={disabled} onClick={() => void submit()}>
                    {template && modified ? 'Проверить изменения' : 'Сохранить шаблон'}
                </Button>
            </Group>
        </>
    )
}
