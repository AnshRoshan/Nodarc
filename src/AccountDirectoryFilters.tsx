import { Button, Flex, FormControl, FormLabel, Input, Select, Text } from "@chakra-ui/react";
import type { AdminOrg } from "./api";
import { EMPTY_ACCOUNT_FILTER, type AccountDirectoryFilter } from "./accountDirectory";

type Props = {
  filter: AccountDirectoryFilter;
  onChange(next: AccountDirectoryFilter): void;
  shown: number;
  total: number;
  // Only the instance-owner console supplies its already-loaded organizations.
  organizations?: readonly AdminOrg[];
};

export default function AccountDirectoryFilters({filter,onChange,shown,total,organizations}:Props) {
  const canClear = !!filter.query || filter.role !== "all" || filter.organization !== "all";
  return <>
    <Flex flexWrap="wrap" gap={2} align="end" mb={2}>
      <FormControl minW="140px" flex="1 1 180px">
        <FormLabel fontSize="xs" mb={1}>Search accounts</FormLabel>
        <Input size="sm" placeholder="Name or login…" autoComplete="off" maxLength={160}
          value={filter.query} onChange={e=>onChange({...filter,query:e.target.value})}/>
      </FormControl>
      <FormControl minW="120px" flex="1 1 130px">
        <FormLabel fontSize="xs" mb={1}>Filter by role</FormLabel>
        <Select size="sm" value={filter.role} onChange={e=>{
          const role=e.target.value;
          if(role==="all"||role==="user"||role==="admin") onChange({...filter,role});
        }}>
          <option value="all">All roles</option>
          <option value="user">Members</option>
          <option value="admin">Org admins</option>
        </Select>
      </FormControl>
      {organizations && <FormControl minW="140px" flex="1 1 180px">
        <FormLabel fontSize="xs" mb={1}>Filter by organization</FormLabel>
        <Select size="sm" value={filter.organization} onChange={e=>{
          const value=e.target.value;
          if(value==="all"||value==="unassigned") onChange({...filter,organization:value});
          else {
            const id=Number(value);
            if(organizations.some(org=>org.id===id)) onChange({...filter,organization:id});
          }
        }}>
          <option value="all">All organizations</option>
          <option value="unassigned">Unassigned</option>
          {organizations.map(org=><option key={org.id} value={org.id}>{org.name} ({org.slug})</option>)}
        </Select>
      </FormControl>}
      <Button variant="outline" size="sm" isDisabled={!canClear} onClick={()=>onChange(EMPTY_ACCOUNT_FILTER)}>Clear filters</Button>
    </Flex>
    <Text role="status" aria-live="polite" color="ink.muted" fontSize="xs" mb={2}>Showing {shown} of {total} accounts</Text>
  </>;
}
