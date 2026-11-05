const getAccountStatusLabel = (status, lastVerifiedTimestamp) => {
  if (status === 'success') return '可用';
  if (status === 'waiting' || status === 'running') return '验证中';
  return status;
};

const arr = [
  { id: 1, email: 'z@test.com', status: 'success', lastOpenedTimestamp: 1000 },
  { id: 2, email: 'a@test.com', status: 'waiting', lastOpenedTimestamp: 2000 },
  { id: 3, email: 'm@test.com', status: 'success', lastOpenedTimestamp: 1500 },
];

const colSortField = 'email';
const colSortOrder = 'desc';

arr.sort((a, b) => {
  let valA = '';
  let valB = '';

  if (colSortField === 'email') {
    valA = a.email || '';
    valB = b.email || '';
  } else if (colSortField === 'lastRunTime') {
    valA = a.lastOpenedTimestamp || 0;
    valB = b.lastOpenedTimestamp || 0;
  }

  if (valA === valB) return a.id - b.id;

  if (typeof valA === 'string' && typeof valB === 'string') {
    const cmp = valA.localeCompare(valB, 'zh');
    return colSortOrder === 'asc' ? cmp : -cmp;
  } else {
    const cmp = valA < valB ? -1 : 1;
    return colSortOrder === 'asc' ? cmp : -cmp;
  }
});

console.log('Sorted:', arr.map(x => x.email));
