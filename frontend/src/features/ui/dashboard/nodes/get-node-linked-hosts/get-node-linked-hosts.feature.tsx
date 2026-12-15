import { ActionIcon, Tooltip } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { LinkedHostsDrawer } from '@widgets/dashboard/nodes/linked-hosts-drawer'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { TbServerCog } from 'react-icons/tb'

import { IProps } from './interfaces'

const GetNodeLinkedHostsFeatureComponent = (props: IProps) => {
    const { nodeUuid } = props
    const { t } = useTranslation()

    const [opened, { open, close }] = useDisclosure()
    const label = t('get-node-linked-hosts.feature.linked-hosts')

    return (
        <>
            <Tooltip label={label}>
                <ActionIcon
                    aria-haspopup="dialog"
                    aria-label={label}
                    color="cyan"
                    onClick={open}
                    size="lg"
                    variant="soft"
                >
                    <TbServerCog size="22px" />
                </ActionIcon>
            </Tooltip>
            <LinkedHostsDrawer nodeUuid={nodeUuid} onClose={close} opened={opened} />
        </>
    )
}

export const GetNodeLinkedHostsFeature = memo(GetNodeLinkedHostsFeatureComponent)
