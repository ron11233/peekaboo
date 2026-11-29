// Entry point for the TypeORM command line.
import { DataSource } from 'typeorm';
import { databaseOptions } from './database-options.js';

export default new DataSource(databaseOptions());
