import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { TresorerieModule } from '../tresorerie/tresorerie.module';
import { AchatsController, FournisseursController, ReceptionsController } from './achats.controller';
import { AchatsService } from './achats.service';
import { FournisseursService } from './fournisseurs.service';
import { ReceptionsService } from './receptions.service';

/** Module métier « Achats » (§5.3). */
@Module({ imports: [StockModule, TresorerieModule], providers: [AchatsService, FournisseursService, ReceptionsService], controllers: [AchatsController, FournisseursController, ReceptionsController] })
export class AchatsModule {}
