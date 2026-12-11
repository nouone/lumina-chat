import { Flex, Text } from '@mantine/core'
import type { FC } from 'react'

export type CustomProviderIconProps = {
  providerId: string
  providerName: string
  size?: number
}

const BG_COLORS = [
  '#1ABC9C', // Vibrant green
  '#3498DB', // Bright blue
  '#9B59B6', // Purple
  '#E67E22', // Orange
  '#E74C3C', // Vivid red
  '#2ECC71', // Grass green
  '#34495E', // Dark blue-gray
  '#F1C40F', // Bright yellow
  '#F39C12', // Orange-yellow
  '#16A085', // Dark green
  '#2980B9', // Dark blue
  '#8E44AD', // Deep purple
  '#2C3E50', // Dark indigo
  '#C0392B', // Dark red
  '#27AE60', // Sea green
  '#7F8C8D', // Elegant gray
]

const DEFAULT_SIZE = 32

export const CustomProviderIcon: FC<CustomProviderIconProps> = ({ providerId, providerName, size = DEFAULT_SIZE }) => {
  const char = providerName.slice(0, 1).toUpperCase() || 'X'
  const color = BG_COLORS[providerId.split('').reduce((sum, cur) => sum + cur.charCodeAt(0), 0) % BG_COLORS.length]
  const textScale = size / DEFAULT_SIZE
  return (
    <Flex w={size} h={size} bg={color} align="center" justify="center" className="rounded-full overflow-hidden">
      <Text span c="white" fz={16} fw="500" lh={1} style={{ transform: `scale(${textScale})` }}>
        {char}
      </Text>
    </Flex>
  )
}

export default CustomProviderIcon
