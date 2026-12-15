import type { NodeDrawerProps } from '../node-form-modal'

import { Center, Drawer, Stack, Text, ThemeIcon } from '@mantine/core'
import { HostCardWidget } from '@widgets/dashboard/hosts/host-card/host-card.widget'
import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { PiListChecks } from 'react-icons/pi'
import { TbListCheck } from 'react-icons/tb'

import { useGetConfigProfiles, useGetHosts, useGetNodes } from '@shared/api/hooks'
import { LoadingScreen } from '@shared/ui'
import { BaseOverlayHeader } from '@shared/ui/overlays/base-overlay-header'
import { SectionCard } from '@shared/ui/section-card'

export const LinkedHostsDrawer = memo(({ nodeUuid, onClose, opened }: NodeDrawerProps) => {
    const { t } = useTranslation()

    return (
        <Drawer
            keepMounted={false}
            onClose={onClose}
            opened={opened}
            overlayProps={{ backgroundOpacity: 0.6, blur: 0 }}
            padding="lg"
            position="right"
            size="800px"
            stackId="node-linked-hosts"
            title={
                <BaseOverlayHeader
                    iconColor="teal"
                    IconComponent={PiListChecks}
                    iconVariant="soft"
                    title={t('linked-hosts-drawer.widget.assigned-hosts')}
                />
            }
        >
            <LinkedHostsContent nodeUuid={nodeUuid} />
        </Drawer>
    )
})

function LinkedHostsContent({ nodeUuid }: Pick<NodeDrawerProps, 'nodeUuid'>) {
    const { t } = useTranslation()
    const { data: hosts } = useGetHosts()
    const { data: configProfiles } = useGetConfigProfiles()
    const { data: nodes } = useGetNodes()

    const nodesByUuid = useMemo(
        () => new Map((nodes ?? []).map((node) => [node.uuid, node] as const)),
        [nodes]
    )

    if (!hosts || !configProfiles) return <LoadingScreen />

    const linkedHosts = hosts.filter((host) => host.nodes.includes(nodeUuid))

    return (
        <Stack gap={0}>
            {linkedHosts.length === 0 && (
                <SectionCard.Root p="xl">
                    <SectionCard.Section>
                        <Center py="xl">
                            <Stack align="center" gap="lg">
                                <ThemeIcon color="gray" radius="xl" size={64} variant="soft">
                                    <TbListCheck size={32} />
                                </ThemeIcon>

                                <Stack align="center" gap="xs">
                                    <Text c="dimmed" fw={600} size="md" ta="center">
                                        {t(
                                            'linked-hosts-drawer.widget.no-hosts-assigned-to-this-node'
                                        )}
                                    </Text>
                                </Stack>
                            </Stack>
                        </Center>
                    </SectionCard.Section>
                </SectionCard.Root>
            )}

            {linkedHosts.map((host) => {
                return (
                    <HostCardWidget
                        configProfiles={configProfiles.configProfiles}
                        item={host}
                        nodesByUuid={nodesByUuid}
                        onSelect={() => {}}
                        openExternal
                        viewOnly
                        key={host.uuid}
                    />
                )
            })}
        </Stack>
    )
}
