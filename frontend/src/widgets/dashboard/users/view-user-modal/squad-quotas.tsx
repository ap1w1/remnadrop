import { Alert, Badge, Button, Card, Group, Menu, Progress, Select, Stack, Text, TextInput } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import { instance } from '@shared/api/axios'
import { queryClient } from '@shared/api'
import { usersQueryKeys } from '@shared/api/hooks'
import { useQuotaTemplates, type QuotaPair } from '@shared/api/hooks/users/quota-templates'
import { nodeOptionLabel } from '@shared/utils/misc/node-option-label'

import {
    availableQuotaNodes, bytesLabel, NodeQuotaTargets, pairKeys, quotaKey, quotaPairLabels, quotaScopeLabel,
    QuotaPairSummary, QuotaTemplateSelector, useQuotaInbounds,
    type QuotaNodes, type QuotaTargets
} from '../node-quota-targets'

type QuotaGroup = {
    id: string
    name: string
    node_uuids: string[]
    inbound_uuid: string | null
    inbound_tag: string | null
    template_uuid: string | null
    targets?: QuotaPair[]
    limit_bytes: string
    used_bytes: string
    blocked: boolean
    threshold_percent: number
}
const gib=1073741824n
const mib=1048576n
function inputFor(raw:string|null):{value:string;unit:string}{
    if(raw===null)return {value:'',unit:'gib'}
    const bytes=BigInt(raw)
    for(const [unit,scale] of [['gib',gib],['mib',mib]] as const){
        const thousandths=bytes*1000n/scale
        if(thousandths*scale/1000n===bytes){
            const fraction=(thousandths%1000n).toString().padStart(3,'0').replace(/0+$/,'')
            return {value:(thousandths/1000n).toString()+(fraction?'.'+fraction:''),unit}
        }
    }
    return {value:raw,unit:'b'}
}
function percent(group:QuotaGroup){const limit=BigInt(group.limit_bytes);return limit===0n?100:Math.min(100,Number(BigInt(group.used_bytes)*100n/limit))}
function validAmount(value:string,unit:string){return /^\d+(\.\d{1,3})?$/.test(value)&&(unit!=='b'||!value.includes('.')||/\.0{1,3}$/.test(value))}
function getError(error:unknown){const response=error as {response?:{data?:{message?:string}}};return response.response?.data?.message||'Не удалось выполнить действие'}
function countLabel(count:number){return `${count} ${count%10===1&&count%100!==11?'нода':count%10>=2&&count%10<=4&&(count%100<12||count%100>14)?'ноды':'нод'}`}

export function SquadQuotas({userUuid}:{userUuid:string}){
    const [groups,setGroups]=useState<QuotaGroup[]>([])
    const [nodes,setNodes]=useState<QuotaNodes>([])
    const inbounds = useQuotaInbounds(nodes)
    const { data: templates = [] } = useQuotaTemplates()
    const [templateUuid,setTemplateUuid] = useState<string>()
    const [formId,setFormId]=useState<string|null>(null)
    const [name,setName]=useState('')
    const [targets,setTargets]=useState<QuotaTargets>({nodeUuids:[]})
    const [limit,setLimit]=useState('')
    const [unit,setUnit]=useState('gib')
    const [pendingSync,setPendingSync]=useState(false)
    const [error,setError]=useState(''),[success,setSuccess]=useState('')
    const [busy,setBusy]=useState(false),[legacy,setLegacy]=useState<string[]>([])
    const latestLoad=useRef(0)
    const url='/api/users/'+userUuid+'/node-quotas'
    const load=async()=>{
        const request=++latestLoad.current
        const [groupResponse,nodeResponse,statusResponse,quotaResponse]=await Promise.all([
            instance.get(url+'/groups'),instance.get('/api/nodes'),instance.get(url+'/status'),instance.get(url)
        ])
        if(request!==latestLoad.current)return
        setGroups(groupResponse.data.response)
        setNodes(nodeResponse.data.response)
        setPendingSync(statusResponse.data.response.pendingSync)
        setLegacy((quotaResponse.data.legacyNeedsReview??[]).map((item:{name:string})=>item.name))
    }
    useEffect(()=>{
        void load().catch(e=>setError(getError(e)))
        const refresh = () => { void load().catch(()=>{}) }
        const timer = window.setInterval(refresh, 30000)
        window.addEventListener('focus', refresh)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener('focus', refresh)
        }
    },[userUuid])
    const act=async(task:()=>Promise<unknown>,message:string)=>{
        setBusy(true);setError('');setSuccess('')
        try{
            await task()
            await load()
            await queryClient.invalidateQueries({queryKey:usersQueryKeys.getUserAccessibleNodes({uuid:userUuid}).queryKey})
            setSuccess(message)
            return true
        }catch(e){setError(getError(e));return false}
        finally{setBusy(false)}
    }
    const openForm=(group?:QuotaGroup)=>{
        setFormId(group?.id??'new')
        setTemplateUuid(group?.template_uuid??undefined)
        setName(group?.name??'')
        setTargets({nodeUuids:group?.node_uuids??[], inboundUuid:group?.inbound_uuid??undefined})
        const input=inputFor(group?.limit_bytes??null)
        setLimit(input.value);setUnit(input.unit)
        setError('');setSuccess('')
    }
    const toBytes=()=>{
        if(!validAmount(limit,unit))throw Error('Введите объём с точностью до 3 знаков; байты должны быть целыми')
        const [whole,fraction='']=limit.split('.')
        const scale=unit==='gib'?gib:unit==='mib'?mib:1n
        const bytes=BigInt(whole)*scale+BigInt(fraction.padEnd(3,'0'))*scale/1000n
        if(bytes>9223372036854775807n)throw Error('Слишком большой лимит')
        return bytes.toString()
    }
    const assigned = new Set(groups.filter(group => group.id !== formId).flatMap(group =>
        group.template_uuid ? pairKeys(group.targets ?? [])
            : group.node_uuids.map(uuid => quotaKey(uuid, group.inbound_uuid))
    ))
    const editing = groups.find(group => group.id === formId)
    const template = templates.find(item => item.id === templateUuid)
    const pairs = editing?.targets ?? template?.targets ?? []
    const labels = quotaPairLabels(nodes)
    const available = availableQuotaNodes(nodes, assigned, targets.inboundUuid)
    const canSave = validAmount(limit,unit) && (templateUuid
        ? Boolean(editing) || (pairs.length > 0 && pairKeys(pairs).every(key => !assigned.has(key) && labels.has(key)))
        : name.trim() && targets.nodeUuids.length > 0 &&
            targets.nodeUuids.every(uuid => available.some(node => node.uuid === uuid)))
    const save=()=>{
        if(!formId||!canSave)return
        try{
            const body=templateUuid ? {templateUuid,limitBytes:toBytes()} : {
                name:name.trim(),nodeUuids:targets.nodeUuids,limitBytes:toBytes(),
                ...(formId === 'new' && targets.inboundUuid && {inboundUuid:targets.inboundUuid})
            }
            const task=formId==='new'?()=>instance.post(url+'/groups',body):()=>instance.put(url+'/groups/'+formId,body)
            void act(task,'Группа сохранена').then(saved=>{if(saved)setFormId(null)})
        }catch(e){setError(String(e))}
    }
    const reset=(group:QuotaGroup)=>{
        const prompt = group.inbound_uuid || group.template_uuid
            ? 'Сбросить расход инбаундов этой группы? Общий расход нод сохранится.'
            : 'Сбросить расход всех нод группы?'
        if(!window.confirm(prompt))return
        void act(()=>instance.post(url+'/groups/'+group.id+'/reset'),'Расход группы сброшен')
    }
    const remove=(group:QuotaGroup)=>{
        const prompt = group.inbound_uuid || group.template_uuid
            ? 'Удалить лимит и счётчики инбаундов этой группы у пользователя? Общий расход нод сохранится.'
            : 'Удалить группу и её лимит? Расход каждой ноды сохранится.'
        if(!window.confirm(prompt))return
        void act(()=>instance.delete(url+'/groups/'+group.id),'Группа удалена')
    }
    const nodeLabels = new Map(nodes.map(node => [node.uuid, nodeOptionLabel(node)]))
    return <Stack gap="sm" data-testid="node-quotas">
        <Group justify="space-between" align="center" gap="xs" wrap="wrap"><Text fw={700}>Группы лимитов нод</Text><Button size="xs" variant="light" disabled={!nodes.length||busy} onClick={()=>openForm()}>+ Группа</Button></Group>
        {legacy.length>0&&<Text c="yellow" size="xs">Старые лимиты сквадов требуют проверки: {legacy.join(', ')}</Text>}
        {pendingSync&&<Text c="yellow" size="xs">Синхронизация доступа с нодой ожидается.</Text>}
        {error&&<Alert color="red" withCloseButton onClose={()=>setError('')} py="xs">{error}</Alert>}
        {success&&<Alert color="teal" withCloseButton onClose={()=>setSuccess('')} py="xs">{success}</Alert>}
        {formId&&<Card withBorder radius="md" p="sm"><Stack gap="xs">
            {formId === 'new' && <QuotaTemplateSelector templates={templates} labels={labels}
                assigned={assigned} value={templateUuid} onChange={setTemplateUuid}/>}
            {templateUuid ? <>
                {editing && <Text fw={600} size="sm">{editing.name}</Text>}
                <QuotaPairSummary labels={labels} targets={pairs} />
            </> : <>
                <TextInput label="Название группы" placeholder="Например, США" value={name} maxLength={80} onChange={event=>setName(event.currentTarget.value)}/>
                <NodeQuotaTargets nodes={nodes} inbounds={inbounds} assigned={assigned} value={targets}
                    onChange={setTargets} locked={formId !== 'new'} inboundTag={editing?.inbound_tag} />
            </>}
            <Group grow align="end" gap="xs"><TextInput label="Лимит группы" value={limit} onChange={event=>setLimit(event.currentTarget.value)}/><Select label="Единицы" data={[{value:'gib',label:'ГиБ'},{value:'mib',label:'МиБ'},{value:'b',label:'Байты'}]} value={unit} onChange={value=>setUnit(value??'gib')} allowDeselect={false}/></Group>
            <Text size="xs" c="dimmed">0 — заблокировать доступ {templateUuid || targets.inboundUuid ? 'к выбранным инбаундам' : 'ко всем инбаундам'} на выбранных нодах.</Text>
            <Group justify="flex-end"><Button variant="subtle" size="xs" disabled={busy} onClick={()=>setFormId(null)}>Отмена</Button><Button size="xs" loading={busy} disabled={!canSave} onClick={save}>Сохранить группу</Button></Group>
        </Stack></Card>}
        {groups.map(group=><Card withBorder radius="md" p="sm" key={group.id} data-testid="node-quota-group"><Stack gap="xs">
            <Group justify="space-between" gap="xs" wrap="wrap"><Text size="sm" fw={600}>{group.name}</Text><Badge color={group.blocked?'red':'violet'} variant="light" size="xs">{group.blocked?'Заблокировано':countLabel(group.node_uuids.length)}</Badge></Group>
            {group.template_uuid ? <>
                <Text size="xs" fw={500}>По шаблону «{templates.find(item => item.id === group.template_uuid)?.name ?? group.name}»</Text>
                <QuotaPairSummary labels={labels} targets={group.targets ?? []} />
            </> : <>
                <Text size="xs" fw={500} style={{overflowWrap:'anywhere'}}>{quotaScopeLabel(inbounds, group.inbound_uuid, group.inbound_tag)}</Text>
                <Text size="xs" c="dimmed" style={{overflowWrap:'anywhere'}}>{group.node_uuids.map(id=>nodeLabels.get(id)??id).join(' · ')}</Text>
            </>}
            <Text size="sm">{bytesLabel(group.used_bytes)} / {bytesLabel(group.limit_bytes)}</Text><Progress value={percent(group)} color={group.blocked?'red':'violet'} size="xs"/>
            <Group gap="xs"><Button variant="light" size="compact-xs" disabled={busy} onClick={()=>openForm(group)}>Изменить</Button><Menu position="bottom-end" withinPortal><Menu.Target><Button variant="subtle" size="compact-xs" disabled={busy} aria-label="Действия с группой">Ещё</Button></Menu.Target><Menu.Dropdown><Menu.Item onClick={()=>reset(group)}>Сбросить расход</Menu.Item><Menu.Item color="red" onClick={()=>remove(group)}>Удалить группу</Menu.Item></Menu.Dropdown></Menu></Group>
        </Stack></Card>)}
        {!groups.length&&<Text ta="center" c="dimmed" size="sm" py="sm">Групп пока нет. Создайте группу для одной или нескольких нод.</Text>}
    </Stack>
}
