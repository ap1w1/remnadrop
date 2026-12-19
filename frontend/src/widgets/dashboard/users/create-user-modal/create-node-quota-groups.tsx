import { ActionIcon, Button, Card, Group, Select, SimpleGrid, Stack, Text, TextInput } from '@mantine/core'
import { TbTrash } from 'react-icons/tb'

import type { QuotaTemplate } from '@shared/api/hooks/users/quota-templates'

import {
    NodeQuotaTargets, pairKeys, quotaKey, quotaPairLabels,
    QuotaPairSummary, QuotaTemplateSelector, useQuotaInbounds,
    type QuotaNodes, type QuotaTargets
} from '../node-quota-targets'

export type NodeQuotaDraft = QuotaTargets & {
    id: string
    name: string
    templateUuid?: string
    amount: string
    unit: 'gib'|'mib'
}
export type NodeQuotaGroupInput = (QuotaTargets & {name:string;limitBytes:string})
    | {templateUuid:string;limitBytes:string}
const units = {gib:1073741824n,mib:1048576n}

function draftKeys(draft: NodeQuotaDraft, templates: QuotaTemplate[]) {
    if (draft.templateUuid) {
        return pairKeys(templates.find(item => item.id === draft.templateUuid)?.targets ?? [])
    }
    return draft.nodeUuids.map(uuid => quotaKey(uuid, draft.inboundUuid))
}

export function parseNodeQuotaGroups(drafts: NodeQuotaDraft[], nodes: QuotaNodes, templates: QuotaTemplate[]): {groups: NodeQuotaGroupInput[]; error: string} {
    const names = new Set<string>(), assigned = new Set<string>()
    const groups: NodeQuotaGroupInput[] = []
    const active = quotaPairLabels(nodes)
    for (const [index, draft] of drafts.entries()) {
        const template = templates.find(item => item.id === draft.templateUuid)
        const name=template?.name??draft.name.trim(),amount=draft.amount.trim().replace(',','.')
        if (draft.templateUuid && !template) return {groups:[],error:'Выберите доступный шаблон квоты'}
        if(!name||name.length>80)return {groups:[],error:`Группа ${index+1}: укажите название до 80 символов`}
        if(names.has(name.toLowerCase()))return {groups:[],error:'Названия групп должны отличаться'}
        names.add(name.toLowerCase())
        if (!template && (!draft.nodeUuids.length || draft.nodeUuids.length > 20)) {
            return {groups:[],error:`Группа ${index+1}: выберите от 1 до 20 нод`}
        }
        for (const key of draftKeys(draft, templates)) {
            if (assigned.has(key)) return {groups:[],error:`Группа ${index+1}: такой лимит для ноды уже задан`}
            if (!active.has(key) && !nodes.some(node => quotaKey(node.uuid) === key)) {
                return {groups:[],error:`Группа ${index+1}: нода или инбаунд недоступны`}
            }
            assigned.add(key)
        }
        if(!/^\d+(\.\d{1,3})?$/.test(amount))return {groups:[],error:`Группа ${index+1}: укажите лимит с точностью до 3 знаков`}
        const [whole,fraction='']=amount.split('.')
        const scale=units[draft.unit]
        const bytes=BigInt(whole)*scale+BigInt(fraction.padEnd(3,'0'))*scale/1000n
        if(bytes>9223372036854775807n)return {groups:[],error:`Группа ${index+1}: лимит слишком большой`}
        groups.push(template ? {templateUuid:template.id,limitBytes:bytes.toString()} : {
            name, nodeUuids: draft.nodeUuids, limitBytes: bytes.toString(),
            ...(draft.inboundUuid && { inboundUuid: draft.inboundUuid })
        })
    }
    return {groups,error:''}
}

export function CreateNodeQuotaGroups({value,onChange,nodes,templates,error}:{
    value:NodeQuotaDraft[]; onChange:(drafts:NodeQuotaDraft[])=>void
    nodes:QuotaNodes; templates:QuotaTemplate[]; error:string
}) {
    const inbounds = useQuotaInbounds(nodes)
    const labels = quotaPairLabels(nodes)
    const update=(id:string,change:Partial<NodeQuotaDraft>)=>onChange(value.map(group=>group.id===id?{...group,...change}:group))
    return <Stack gap="sm" data-testid="create-node-quotas">
        <Group justify="space-between" align="center" wrap="wrap"><div><Text fw={600} size="sm">Группы лимитов нод</Text><Text c="dimmed" size="xs">Одна группа может включать одну или несколько нод с общим лимитом.</Text></div>
            <Button size="compact-sm" variant="light" disabled={value.length>=50||nodes.length===0} onClick={()=>onChange([...value,{id:Math.random().toString(36).slice(2),name:'',nodeUuids:[],amount:'',unit:'gib'}])}>+ Группа</Button></Group>
        {value.map((group,index)=>{
            const assigned = new Set(value.filter(item => item.id !== group.id).flatMap(item => draftKeys(item, templates)))
            const template = templates.find(item => item.id === group.templateUuid)
            return <Card key={group.id} withBorder radius="md" p="sm"><Stack gap="xs">
                <Group justify="space-between"><Text fw={600} size="xs">Группа {index+1}</Text><ActionIcon variant="subtle" color="red" aria-label={`Удалить группу ${index+1}`} onClick={()=>onChange(value.filter(item=>item.id!==group.id))}><TbTrash size={16}/></ActionIcon></Group>
                <QuotaTemplateSelector templates={templates} labels={labels} assigned={assigned}
                    value={group.templateUuid} onChange={templateUuid => update(group.id, {templateUuid})} />
                {template && <QuotaPairSummary labels={labels} targets={template.targets} />}
                {!group.templateUuid && <>
                    <TextInput label="Название группы" placeholder="Например, США" value={group.name} maxLength={80} onChange={event=>update(group.id,{name:event.currentTarget.value})}/>
                    <NodeQuotaTargets nodes={nodes} inbounds={inbounds} assigned={assigned}
                        value={group} onChange={targets => update(group.id, targets)} />
                </>}
                <SimpleGrid cols={{base:1,sm:2}} style={{alignItems:'end'}}><TextInput label="Общий лимит" placeholder="10" inputMode="decimal" value={group.amount} onChange={event=>update(group.id,{amount:event.currentTarget.value})}/><Select label="Единицы" allowDeselect={false} value={group.unit} data={[{value:'gib',label:'ГиБ'},{value:'mib',label:'МиБ'}]} onChange={unit=>update(group.id,{unit:unit==='mib'?'mib':'gib'})}/></SimpleGrid>
            </Stack></Card>
        })}
        {error&&<Text c="red" size="xs">{error}</Text>}
    </Stack>
}
