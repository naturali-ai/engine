#!/usr/bin/env node
import { auditFile } from './auditFile';

const { code, output } = await auditFile(process.argv[2]);
(code === 0 ? process.stdout : process.stderr).write(`${output}\n`);
process.exitCode = code;
