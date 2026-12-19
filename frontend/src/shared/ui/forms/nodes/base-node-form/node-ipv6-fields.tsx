import { Input, Stack, Switch, TextInput } from '@mantine/core'
import { UseFormReturnType } from '@mantine/form'
import { useForceUpdate } from '@mantine/hooks'
import { CreateNodeCommand, UpdateNodeCommand } from '@remnawave/backend-contract'
import { TbNetwork } from 'react-icons/tb'

export function NodeIpv6Fields<T extends CreateNodeCommand.Request | UpdateNodeCommand.Request>({
    form
}: {
    form: UseFormReturnType<T>
}) {
    // Both node forms are uncontrolled. Only these dependent fields need to re-render.
    const refresh = useForceUpdate()
    form.watch('backupIpv6', refresh)
    form.watch('ipv6FailoverEnabled', refresh)
    form.watch('ipv6AutoReturn', refresh)

    const { backupIpv6, ipv6FailoverEnabled = true, ipv6AutoReturn = true } = form.getValues()
    const address = form.getInputProps('backupIpv6')

    return (
        <Stack gap="xs">
            <TextInput
                autoComplete="off"
                description="Только для управления нодой. Используется тот же порт."
                error={
                    address.error &&
                    'Укажите глобальный или частный (ULA) IPv6 без скобок и порта.'
                }
                label="Резервный IPv6"
                leftSection={<TbNetwork size={16} />}
                onChange={(event) => address.onChange(event.currentTarget.value.trim() || null)}
                placeholder="2001:db8::1"
                rightSection={
                    backupIpv6 && (
                        <Input.ClearButton
                            aria-label="Очистить резервный IPv6"
                            onClick={() => address.onChange(null)}
                        />
                    )
                }
                spellCheck={false}
                value={backupIpv6 ?? ''}
            />
            {backupIpv6 && (
                <>
                    <Switch
                        checked={ipv6FailoverEnabled}
                        color="teal"
                        label="Переключаться на IPv6 при потере связи"
                        onChange={form.getInputProps('ipv6FailoverEnabled').onChange}
                    />
                    <Switch
                        checked={ipv6FailoverEnabled && ipv6AutoReturn}
                        color="teal"
                        disabled={!ipv6FailoverEnabled}
                        label="Возвращаться на основной адрес при восстановлении связи"
                        onChange={form.getInputProps('ipv6AutoReturn').onChange}
                    />
                </>
            )}
        </Stack>
    )
}
