import { ActionIcon, Tooltip } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { NodeUsersUsageDrawer } from '@widgets/dashboard/nodes/node-users-usage-statistic'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { PiChartBarDuotone } from 'react-icons/pi'

import { IProps } from './interfaces'

const GetNodeUsersUsageFeatureComponent = (props: IProps) => {
    const { nodeUuid } = props
    const { t } = useTranslation()

    const [opened, { open, close }] = useDisclosure()
    const label = t('get-user-usage.feature.show-usage')

    return (
        <>
            <Tooltip label={label}>
                <ActionIcon
                    aria-haspopup="dialog"
                    aria-label={label}
                    color="indigo"
                    onClick={open}
                    size="lg"
                    variant="soft"
                >
                    <PiChartBarDuotone size="22px" />
                </ActionIcon>
            </Tooltip>
            <NodeUsersUsageDrawer nodeUuid={nodeUuid} onClose={close} opened={opened} />
        </>
    )
}

export const GetNodeUsersUsageFeature = memo(GetNodeUsersUsageFeatureComponent)
