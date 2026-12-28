cd /srv/ai-dev
set -a && source /srv/ai-dev/.env && set +a
docker compose exec -T control-plane node -e "
  (async () => {
    const h = { Authorization: 'Bearer ' + process.env.API_TOKEN, 'Content-Type': 'application/json' };
    const r = await fetch('http://127.0.0.1:3000/api/tools/delete_project', {
      method: 'POST', headers: h, body: JSON.stringify({ project_id: 'proj_8d581e7e9092' })
    }).then(r => r.json());
    console.log(JSON.stringify(r));
  })();
"
