// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Audit, fieldsOf, safeBody } from '../audit/audited';
import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiSecurity, ApiTags, PartialType } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
import { Permission, Public, Roles, Scopes } from '../common/decorators';
import { sniffImage, SLIDE_TYPES } from '../display/display.module';
import { PrismaService } from '../prisma/prisma.service';

/** Icon addresses: http(s), or an icon uploaded here */
const ICON_URL = /^(https?:\/\/\S+|\/api\/v1\/categories\/[0-9a-f-]{36}\/image\/(image|active)\?v=\d+)$/;
/** Upload slots: the normal icon and the icon while selected */
const SLOTS = ['image', 'active'] as const;
type Slot = (typeof SLOTS)[number];
const fieldOf = (slot: Slot) => (slot === 'image' ? 'imageUrl' : 'activeImageUrl');
/** Largest icon upload */
const MAX_ICON_BYTES = 2 * 1024 * 1024;

export class CreateCategoryDto {
  @IsString() @MaxLength(100)
  name: string;

  /** Khmer name */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(100)
  nameKm?: string | null;

  @IsOptional() @IsUUID()
  parentId?: string;

  /** Icon on the POS tab: a web address (https://…) or an uploaded icon (/api/v1/categories/…); null = none */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(1000) @Matches(ICON_URL, { message: 'Icon must be an https:// address' })
  imageUrl?: string | null;

  /** Icon while the tab is selected; null = the normal icon */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(1000) @Matches(ICON_URL, { message: 'Selected icon must be an https:// address' })
  activeImageUrl?: string | null;
}


export class UpdateCategoryDto extends PartialType(CreateCategoryDto) {}

@Injectable()
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  list() {
    return this.prisma.category.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
  }

  create(dto: CreateCategoryDto) {
    return this.prisma.category.create({ data: dto });
  }

  update(id: string, dto: UpdateCategoryDto) {
    return this.prisma.category.update({ where: { id }, data: dto });
  }

  /** Save an uploaded icon and point the category at it. */
  async upload(id: string, slot: Slot, body: unknown, contentType?: string) {
    if (!SLOTS.includes(slot)) throw new BadRequestException('Slot must be image or active');
    if (!Buffer.isBuffer(body) || !body.length) throw new BadRequestException('Send the picture itself as the body: a JPG, PNG or WebP file');
    if (body.length > MAX_ICON_BYTES) throw new BadRequestException('The icon is larger than 2 MB');
    const kind = sniffImage(body);
    if (!kind) throw new BadRequestException('This file is not a JPG, PNG or WebP picture');
    if (contentType && !SLIDE_TYPES.includes(contentType.split(';')[0].trim())) throw new BadRequestException('Use a JPG, PNG or WebP picture');
    const cat = await this.prisma.category.findUnique({ where: { id }, select: { id: true } });
    if (!cat) throw new NotFoundException('Category not found');
    const data = { mimeType: kind, image: new Uint8Array(body), sizeBytes: body.length };
    await this.prisma.categoryPhoto.upsert({ where: { categoryId_slot: { categoryId: id, slot } }, create: { categoryId: id, slot, ...data }, update: data });
    return this.prisma.category.update({ where: { id }, data: { [fieldOf(slot)]: `/api/v1/categories/${id}/image/${slot}?v=${Date.now()}` } });
  }

  /** Remove an uploaded icon (a BROWN icon address is cleared too). */
  async removeIcon(id: string, slot: Slot) {
    if (!SLOTS.includes(slot)) throw new BadRequestException('Slot must be image or active');
    await this.prisma.categoryPhoto.deleteMany({ where: { categoryId: id, slot } });
    return this.prisma.category.update({ where: { id }, data: { [fieldOf(slot)]: null } });
  }

  icon(id: string, slot: string) {
    return this.prisma.categoryPhoto.findUnique({ where: { categoryId_slot: { categoryId: id, slot } }, select: { image: true, mimeType: true } });
  }

  remove(id: string) {
    // Products in this category become uncategorised (onDelete: SetNull).
    return this.prisma.category.delete({ where: { id } });
  }
}

@ApiTags('Categories')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Scopes('products:read')
  @Get()
  list() {
    return this.categories.list();
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Post()
  @Audit('CATEGORY_CREATED', ({ result: r }) => ({ entityType: 'category', entityId: r?.id, summary: `Category "${r?.name}" created` }))
  create(@Body() dto: CreateCategoryDto) {
    return this.categories.create(dto);
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Patch(':id')
  @Audit('CATEGORY_CHANGED', ({ result: r, body }) => ({ entityType: 'category', entityId: r?.id, summary: `Category "${r?.name}": ${fieldsOf(body)}`, details: safeBody(body) }))
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCategoryDto) {
    return this.categories.update(id, dto);
  }

  /** Upload a tab icon: the picture itself as the body (JPG, PNG or WebP, at most 2 MB). */
  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Post(':id/image/:slot')
  @HttpCode(200)
  @Audit('CATEGORY_CHANGED', ({ result: r, params }) => ({ entityType: 'category', entityId: r?.id, summary: `Category "${r?.name}": new ${params.slot === 'active' ? 'selected ' : ''}icon` }))
  upload(@Param('id', ParseUUIDPipe) id: string, @Param('slot') slot: Slot, @Body() body: unknown, @Headers('content-type') contentType?: string) {
    return this.categories.upload(id, slot, body, contentType);
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Delete(':id/image/:slot')
  @Audit('CATEGORY_CHANGED', ({ result: r, params }) => ({ entityType: 'category', entityId: r?.id, summary: `Category "${r?.name}": ${params.slot === 'active' ? 'selected ' : ''}icon removed` }))
  removeIcon(@Param('id', ParseUUIDPipe) id: string, @Param('slot') slot: Slot) {
    return this.categories.removeIcon(id, slot);
  }

  /** The uploaded icon. Public, so the POS tabs show it with a plain <img>; ?v= changes with each upload. */
  @Public()
  @Get(':id/image/:slot')
  async icon(@Param('id', ParseUUIDPipe) id: string, @Param('slot') slot: string, @Res() res: Response) {
    const row = await this.categories.icon(id, slot);
    if (!row) throw new NotFoundException('No icon');
    res.setHeader('Content-Type', row.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(row.image));
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Delete(':id')
  @HttpCode(204)
  @Audit('CATEGORY_DELETED', ({ params, before }) => ({ entityType: 'category', entityId: params.id, summary: `Category "${before?.name ?? params.id}" deleted` }), (db, c) => db.category.findUnique({ where: { id: c.params.id } }))
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.categories.remove(id);
  }
}

@Module({ controllers: [CategoriesController], providers: [CategoriesService] })
export class CategoriesModule {}
