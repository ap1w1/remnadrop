import { Badge, Group, Text } from '@mantine/core'
import { GetOneNodeCommand } from '@remnawave/backend-contract'

type Node = GetOneNodeCommand.Response['response']

function managementStatus(node: Node) {
    if (node.isDisabled) return { label: 'Отключена', color: 'gray' }
    if (node.isConnecting) return { label: 'Подключение', color: 'yellow' }
    if (!node.isConnected) return { label: 'Нет связи', color: 'red' }
    if (node.ipv6FailoverEnabled && node.isUsingBackupIpv6) {
        return { label: 'Резерв IPv6', color: 'orange', address: node.backupIpv6 }
    }
    return { label: 'Основной', color: 'teal', address: node.address }
}

export function NodeManagementBadge({ node, details }: { node: Node; details?: boolean }) {
    if (!node.backupIpv6) return null

    const { label, color, address } = managementStatus(node)
    const badge = (
        <Badge color={color} size="sm" title={address || undefined} tt="none" variant="light">
            {label}
        </Badge>
    )

    if (!details) return badge

    return (
        <Group gap="xs">
            <Text c="dimmed" size="sm">
                Управление
            </Text>
            {badge}
            {address && (
                <Text ff="monospace" size="xs" style={{ overflowWrap: 'anywhere' }}>
                    {address}
                </Text>
            )}
        </Group>
    )
}
