import { DrawerStackContext, Modal, ModalProps, ModalStackContext } from '@mantine/core'
import { useModals } from '@mantine/modals'
import { useContext, useEffect, useEffectEvent } from 'react'

export interface NodeDrawerProps {
    nodeUuid: string
    onClose: () => void
    opened: boolean
}

function NodeDialog(props: ModalProps) {
    const stack = useContext(ModalStackContext)
    const previewId = useModals().modals.at(-1)?.id

    // Global previews live outside this tree. Register them like local dialogs
    // so Escape closes only the preview, leaving the profile selection intact.
    const registerPreview = useEffectEvent((id: string) => {
        if (!stack) return
        stack.addModal(id, stack.maxZIndex)
        return () => stack.removeModal(id)
    })

    useEffect(() => {
        if (props.opened && previewId) return registerPreview(previewId)
    }, [props.opened, previewId])

    // Keep node drawers under this provider so only the top dialog handles focus and Escape.
    return (
        <DrawerStackContext.Provider value={stack}>
            <Modal {...props} />
        </DrawerStackContext.Provider>
    )
}

export function NodeFormModal(props: ModalProps) {
    return (
        <Modal.Stack>
            <NodeDialog {...props} />
        </Modal.Stack>
    )
}
