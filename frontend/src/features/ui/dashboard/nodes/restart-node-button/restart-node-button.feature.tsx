import { Menu, Modal } from '@mantine/core'
import { useTranslation } from 'react-i18next'
import { TbReload, TbRocket } from 'react-icons/tb'

import { BaseOverlayHeader } from '@shared/ui/overlays/base-overlay-header'

import { RestartNodeModalContentFeature } from './restart-node.modal-content.feature'

interface ButtonProps {
    disabled: boolean
    onClick: () => void
}

export function RestartNodeButtonFeature({ disabled, onClick }: ButtonProps) {
    const { t } = useTranslation()

    return (
        <Menu.Item
            aria-haspopup="dialog"
            color="teal"
            disabled={disabled}
            leftSection={<TbReload size="1rem" />}
            onClick={onClick}
        >
            {t('restart-node-button.feature.restart')}
        </Menu.Item>
    )
}

interface ModalProps {
    nodeUuid: string
    onClose: () => void
    onSuccess: () => void
    opened: boolean
}

export function RestartNodeModalFeature({ nodeUuid, onClose, onSuccess, opened }: ModalProps) {
    const { t } = useTranslation()

    return (
        <Modal
            centered
            onClose={onClose}
            opened={opened}
            size="md"
            stackId="restart-node"
            title={
                <BaseOverlayHeader
                    iconColor="teal"
                    IconComponent={TbRocket}
                    iconVariant="soft"
                    title={t('restart-node-button.feature.restart')}
                />
            }
        >
            <RestartNodeModalContentFeature
                handleClose={() => {
                    onClose()
                    onSuccess()
                }}
                nodeUuid={nodeUuid}
            />
        </Modal>
    )
}
