import { LocationTracker } from './location-tracker.ios'
import { ensureFineLocationPermission } from './location-permissions.ios'
import { addCompassListener, setCompassEnabled } from './compass.ios'
import { getDeclinationDegrees, refreshDeclination } from '../apps/compass/declination'
import { type MapsQuery, type NavigationSensorEvent, type NavigationSensorRequest } from '../apps/navigate/navigation-sensors-messages'
declare const FaceclawMaps: any

/** Core Location stays on main; the shared Navigate worker receives only JSON. */
export class IosNavigationSensors {
  private generation = 0
  private id = 0
  private tracker: LocationTracker | null = null
  private offCompass: (() => void) | null = null
  private readonly owner = 'worker:navigate'
  constructor(private readonly reply: (event: NavigationSensorEvent) => void) {}
  handle(request: NavigationSensorRequest): void {
    if (request.action === 'compass') {
      if (request.enabled && !this.offCompass) {
        refreshDeclination()
        this.offCompass = addCompassListener(event => this.reply({ kind: 'compass', event, declination: getDeclinationDegrees() }))
      } else if (!request.enabled) { this.offCompass?.(); this.offCompass = null }
      setCompassEnabled(request.enabled, this.owner)
    } else if (request.action === 'maps') {
      this.askMaps(request.query, json => this.reply({ kind: 'maps', id: request.id, json }))
    } else if (request.action === 'activity') {
      if (request.id === this.id) this.tracker?.setActivity(request.activity)
    } else if (request.action === 'stop') {
      if (request.id === this.id) this.stopLocation()
    } else {
      this.stopLocation(); this.id = request.id
      const generation = this.generation
      void ensureFineLocationPermission().then(granted => {
        if (generation !== this.generation) return
        if (!granted) {
          this.stopLocation()
          this.reply({ kind: 'error', id: request.id, code: 'denied', message: 'Precise location is required for navigation. Enable it in the phone’s Settings, then retry.' })
          return
        }
        refreshDeclination()
        this.tracker = new LocationTracker({
          onLocation: location => {
            if (generation === this.generation) this.reply({ kind: 'location', id: request.id, location })
          },
          onError: (message, code) => {
            if (generation !== this.generation) return
            this.stopLocation(); this.reply({ kind: 'error', id: request.id, message, code })
          },
          onWaitingForPhone: () => {
            if (generation === this.generation) this.reply({ kind: 'waiting-for-phone', id: request.id })
          },
        })
        this.tracker.start(request.intervalMs, request.activity)
      }).catch(error => {
        if (generation !== this.generation) return
        this.stopLocation(); this.reply({ kind: 'error', id: request.id, message: String(error.message ?? error) })
      })
    }
  }
  private askMaps(query: MapsQuery, answer: (json: string) => void): void {
    if (query.kind === 'search') {
      FaceclawMaps.searchLatitudeLongitudeRadiusCompletion(query.query, query.near.latitude, query.near.longitude, query.radiusMeters, answer)
      return
    }
    const { mode, from, to } = query
    if (query.kind === 'routes') FaceclawMaps.routesFromLatitudeFromLongitudeToLatitudeToLongitudeCompletion(mode, from.latitude, from.longitude, to.latitude, to.longitude, answer)
    else FaceclawMaps.travelTimeFromLatitudeFromLongitudeToLatitudeToLongitudeCompletion(mode, from.latitude, from.longitude, to.latitude, to.longitude, answer)
  }
  private stopLocation(): void {
    ++this.generation; this.id = 0
    this.tracker?.stop(); this.tracker = null
  }
  stop(): void {
    this.stopLocation()
    this.offCompass?.(); this.offCompass = null
    setCompassEnabled(false, this.owner)
  }
}
