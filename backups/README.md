# BACKUPS DEL SISTEMA NEOCONTA

Este directorio contiene herramientas y snapshots cifrados para la migración y recuperación ante desastres de NeoConta.

## Archivos en este repositorio:
1. `system_snapshot.enc`: Snapshot operativo cifrado con **AES-256-GCM** y derivación de clave **PBKDF2-HMAC-SHA256** (100.000 iteraciones).
   - Última captura productiva en vivo: **2026-12-22** (45 archivos: base SQLite consistente `prisma/neoconta.db` vía `sqlite3.backup`, directorio `data/` completo con certificados AFIP/ARCA, claves privadas, historiales fiscales, ledgers y usuarios, variables `.env*` e infraestructura del VPS `infra/` con Nginx, PM2 y crontab).
   - Cifrado con clave de recuperación aleatoria independiente (no almacenada en el repositorio). Es seguro para GitHub ya que no expone ningún dato en texto plano.

## Cómo restaurar en un nuevo servidor:
```bash
node scripts/restore_system.mjs --key "<CLAVE_DE_RECUPERACION>"
```
*(La clave de recuperación se resguarda únicamente fuera del repositorio, en la carpeta local de respaldo y en el registro seguro del propietario).*

## Cómo generar un nuevo snapshot:
```bash
node scripts/backup_manager.mjs
```

Para una guía completa paso a paso, consulte [docs/SERVER_MIGRATION_GUIDE.md](../docs/SERVER_MIGRATION_GUIDE.md).
